import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("./hdf5Interface", () => ({
  isDandiAssetUrl: (url: string) => /^https:\/\/api[.-]/.test(url),
  watermarkRedirectTarget: async (_url: string, target: string) => target,
}));

const { getExternalVideoAssetPath, resolveExternalVideoFromFile } =
  await import("./externalVideoUtils");

const DANDI = "https://api.dandiarchive.org";
const EMBER = "https://api-dandi.emberarchive.org";
const SANDBOX = "https://api.sandbox.dandiarchive.org";

/**
 * Stubs fetch with an archive that holds these assets (asset ID to path). Like
 * the real one, its asset list returns every path that starts with `path`, but
 * the real one also ignores letter case. Returns the URLs that were requested.
 */
const stubArchive = (assets: Record<string, string>) => {
  const requests: string[] = [];
  vi.stubGlobal("fetch", async (url: string) => {
    requests.push(url);
    const { pathname, searchParams } = new URL(url);
    if (pathname.endsWith("/download/")) {
      return { ok: true, status: 200, url: `https://blobs.example${pathname}` };
    }
    const assetId = pathname.match(/^\/api\/assets\/([^/]+)\/$/)?.[1];
    const body = assetId
      ? { path: assets[assetId] }
      : {
          results: Object.entries(assets)
            .filter(([, path]) => path.startsWith(searchParams.get("path")!))
            .map(([asset_id, path]) => ({ asset_id, path })),
        };
    return { ok: true, status: 200, json: async () => body };
  });
  return requests;
};

beforeEach(() => {
  vi.stubGlobal("localStorage", { getItem: () => null });
});

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("getExternalVideoAssetPath", () => {
  const nwb = "sub-01/ses-1/ecephys/x.nwb";

  it.each([
    [nwb, "video.mp4", "sub-01/ses-1/ecephys/video.mp4"],
    [nwb, "folder/video.mp4", "sub-01/ses-1/ecephys/folder/video.mp4"],
    [nwb, "./folder/video.mp4", "sub-01/ses-1/ecephys/folder/video.mp4"],
    [nwb, "../beh/video.mp4", "sub-01/ses-1/beh/video.mp4"],
    [nwb, "../../video.mp4", "sub-01/video.mp4"],
    [nwb, "../../../video.mp4", "video.mp4"],
    [nwb, "./../beh//video.mp4", "sub-01/ses-1/beh/video.mp4"],
    [nwb, "a/../b/video.mp4", "sub-01/ses-1/ecephys/b/video.mp4"],
    [nwb, "..\\beh\\video.mp4", "sub-01/ses-1/beh/video.mp4"],
    [nwb, "/folder/video.mp4", "sub-01/ses-1/ecephys/folder/video.mp4"],
    [nwb, ".video.mp4", "sub-01/ses-1/ecephys/.video.mp4"],
    [nwb, "..video.mp4", "sub-01/ses-1/ecephys/..video.mp4"],
    ["x.nwb", "video.mp4", "video.mp4"],
    ["x.nwb", "./folder/video.mp4", "folder/video.mp4"],
  ])("from %s follows %s to %s", (nwbAssetPath, externalFile, expected) => {
    expect(getExternalVideoAssetPath(nwbAssetPath, externalFile)).toBe(
      expected,
    );
  });

  it.each([
    ["x.nwb", "../video.mp4"],
    [nwb, "../../../../video.mp4"],
    [nwb, "../../../../sub-01/video.mp4"],
  ])("from %s refuses %s", (nwbAssetPath, externalFile) => {
    expect(() => getExternalVideoAssetPath(nwbAssetPath, externalFile)).toThrow(
      `The external_file path "${externalFile}" points outside the dandiset.`,
    );
  });
});

describe("resolveExternalVideoFromFile", () => {
  it("searches for the encoded path that the relative path leads to", async () => {
    const requests = stubArchive({
      "nwb-1": "sub-01/ecephys/x.nwb",
      "video-1": "sub-01/beh+image/video 1.mp4",
    });
    expect(
      await resolveExternalVideoFromFile(
        `${DANDI}/api/assets/nwb-1/download/`,
        "../beh+image/video 1.mp4",
        "000001",
        "draft",
      ),
    ).toBe("https://blobs.example/api/assets/video-1/download/");
    expect(requests).toEqual([
      `${DANDI}/api/assets/nwb-1/`,
      `${DANDI}/api/dandisets/000001/versions/draft/assets/?path=sub-01%2Fbeh%2Bimage%2Fvideo%201.mp4`,
      `${DANDI}/api/assets/video-1/download/`,
    ]);
  });

  it("takes the asset at exactly that path when a longer name comes first", async () => {
    const requests = stubArchive({
      "nwb-2": "sub-01/x.nwb",
      "sidecar-2": "sub-01/video.mp4.json",
      "video-2": "sub-01/video.mp4",
    });
    await resolveExternalVideoFromFile(
      `${DANDI}/api/assets/nwb-2/download/`,
      "./video.mp4",
      "000001",
      "draft",
    );
    expect(requests).toContain(`${DANDI}/api/assets/video-2/download/`);
  });

  it.each([
    ["EMBER", EMBER],
    ["the DANDI sandbox", SANDBOX],
  ])("asks only %s for a file that is there", async (_name, apiBaseUrl) => {
    const requests = stubArchive({
      "nwb-3": "sub-01/ecephys/x.nwb",
      "video-3": "sub-01/video.mp4",
    });
    await resolveExternalVideoFromFile(
      `${apiBaseUrl}/api/assets/nwb-3/download/`,
      "../video.mp4",
      "000002",
      "0.1.0",
    );
    expect(requests).toEqual([
      `${apiBaseUrl}/api/assets/nwb-3/`,
      `${apiBaseUrl}/api/dandisets/000002/versions/0.1.0/assets/?path=sub-01%2Fvideo.mp4`,
      `${apiBaseUrl}/api/assets/video-3/download/`,
    ]);
  });

  it("names the path when no asset is exactly there", async () => {
    stubArchive({
      "nwb-4": "sub-01/ecephys/x.nwb",
      // Where the ".." used to be dropped, and a longer name.
      "video-4": "sub-01/ecephys/video.mp4",
      "sidecar-4": "sub-01/video.mp4.json",
    });
    await expect(
      resolveExternalVideoFromFile(
        `${DANDI}/api/assets/nwb-4/download/`,
        "../video.mp4",
        "000001",
        "draft",
      ),
    ).rejects.toThrow(
      "Could not find the external video asset at sub-01/video.mp4.",
    );
  });

  it("does not search when the path leads out of the dandiset", async () => {
    const requests = stubArchive({ "nwb-5": "sub-01/x.nwb" });
    await expect(
      resolveExternalVideoFromFile(
        `${DANDI}/api/assets/nwb-5/download/`,
        "../../video.mp4",
        "000001",
        "draft",
      ),
    ).rejects.toThrow("points outside the dandiset");
    expect(requests).toEqual([`${DANDI}/api/assets/nwb-5/`]);
  });

  it("looks up a video once but follows its download redirect on every call", async () => {
    const requests = stubArchive({
      "nwb-6": "sub-01/ecephys/x.nwb",
      "video-6": "sub-01/video.mp4",
    });
    const resolve = () =>
      resolveExternalVideoFromFile(
        `${DANDI}/api/assets/nwb-6/download/`,
        "../video.mp4",
        "000001",
        "draft",
      );
    await resolve();
    const first = requests.length;
    await resolve();
    expect(requests.slice(first)).toEqual([
      `${DANDI}/api/assets/video-6/download/`,
    ]);
  });

  it("returns an absolute URL as it is, without a request", async () => {
    const requests = stubArchive({});
    const url = "https://example.org/a/../video.mp4";
    expect(
      await resolveExternalVideoFromFile(
        `${DANDI}/api/assets/nwb-7/download/`,
        url,
        "000001",
        "draft",
      ),
    ).toBe(url);
    expect(requests).toEqual([]);
  });

  it("resolves a file served from localhost by file name only", async () => {
    const requests = stubArchive({});
    expect(
      await resolveExternalVideoFromFile(
        "http://localhost:8000/files/x.nwb",
        "../../beh/video.mp4",
        null,
        "draft",
      ),
    ).toBe("http://localhost:8000/files/video.mp4");
    expect(requests).toEqual([]);
  });
});
