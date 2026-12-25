// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

// A trials table of 12 rows, four in each of the blocks 0, 2 and 10.
const columns: { [name: string]: ArrayLike<unknown> } = {
  start_time: Float64Array.from({ length: 12 }, (_, i) => 10 * i),
  // Missing for the whole of block 2.
  reward_time: Float64Array.from({ length: 12 }, (_, i) =>
    i >= 4 && i < 8 ? NaN : 10 * i + 1,
  ),
  block: Int32Array.from([10, 10, 10, 10, 2, 2, 2, 2, 0, 0, 0, 0]),
  side: Array.from({ length: 12 }, (_, i) => (i % 2 ? "left, far" : "right")),
};
const table = {
  path: "/intervals/trials",
  attrs: { neurodata_type: "TimeIntervals" },
  subgroups: [],
  datasets: Object.keys(columns).map((name) => ({
    name,
    path: `/intervals/trials/${name}`,
    shape: [12],
    attrs: {},
  })),
};
vi.mock("@hdf5Interface", () => ({
  useHdf5Group: () => table,
  getHdf5Group: async (_url: string, path: string) => ({ ...table, path }),
  getHdf5DatasetData: async (_url: string, path: string) =>
    columns[path.split("/").pop()!],
}));
const noObjects = { neurodataObjects: [] };
vi.mock("../../useNeurodataObjects", () => ({
  useNeurodataObjects: () => noObjects,
}));
const getDataForTimeRange = vi.fn(async (start: number, end: number) => ({
  timestamps: [start, end],
  data: [[1, 2]],
}));
vi.mock("../simple-timeseries/TimeseriesClient", () => ({
  default: {
    create: async () => ({
      numChannels: 1,
      samplingFrequency: 1,
      getDataForTimeRange,
    }),
  },
}));

const { default: EventRelatedSignalView } =
  await import("./EventRelatedSignalView");

const open = (hash: string) => {
  window.location.hash = hash;
  return render(
    <EventRelatedSignalView
      nwbUrl="u"
      path="/intervals/trials"
      secondaryPaths={["/acquisition/signal"]}
    />,
  );
};
const legend = () => screen.getAllByTitle(/^(Hide|Show) /);
const swatchColor = (title: string) =>
  (screen.getByTitle(title).firstElementChild as HTMLElement).style.background;
const hiddenInUrl = () =>
  new URLSearchParams(window.location.hash.slice(1)).getAll("ta_hide");

describe("EventRelatedSignalView legend", () => {
  beforeEach(() => {
    getDataForTimeRange.mockClear();
    vi.spyOn(HTMLCanvasElement.prototype, "getContext").mockReturnValue(null);
  });
  afterEach(() => {
    cleanup();
    vi.restoreAllMocks();
  });

  it("lists the groups by value and hides one on click", async () => {
    open("ta_groupby=block");
    await screen.findByText("start_time (12 intervals)");
    expect(legend().map((e) => e.textContent)).toEqual([
      "0 (4)",
      "2 (4)",
      "10 (4)",
    ]);
    const reads = getDataForTimeRange.mock.calls.length;
    const color = swatchColor("Hide 10");
    expect(color).not.toBe("");

    fireEvent.click(screen.getByTitle("Hide 2"));
    screen.getByText("start_time (8 of 12 intervals)");
    expect(legend().map((e) => e.getAttribute("aria-pressed"))).toEqual([
      "true",
      "false",
      "true",
    ]);
    // The other groups keep their colors.
    expect(swatchColor("Hide 10")).toBe(color);
    // The entry stays, with its own count.
    expect(screen.getByTitle("Show 2").textContent).toBe("2 (4)");
    expect(hiddenInUrl()).toEqual(["2"]);

    fireEvent.click(screen.getByTitle("Show 2"));
    // Waiting gives a read that a click started the time to show up below.
    await screen.findByText("start_time (12 intervals)");
    expect(hiddenInUrl()).toEqual([]);
    expect(getDataForTimeRange).toHaveBeenCalledTimes(reads);
  });

  it("removes the plot of a hidden group in split display", async () => {
    open("ta_groupby=block&ta_groupdisp=split");
    await screen.findByText("start_time · 10 (4)");
    fireEvent.click(screen.getByTitle("Hide 10"));
    expect(screen.queryByText("start_time · 10 (4)")).toBeNull();
    screen.getByText("start_time · 2 (4)");
  });

  it("leaves hidden groups out of the missing alignment times", async () => {
    open("ta_groupby=block&ta_align=reward_time");
    await screen.findByText(
      "reward_time (8 of 12 intervals; 4 without reward_time)",
    );
    fireEvent.click(screen.getByTitle("Hide 2"));
    screen.getByText("reward_time (8 of 12 intervals)");
  });

  it("blames an empty plot on missing times only if all are missing", async () => {
    // The maximum leaves only block 10 with intervals.
    open("ta_groupby=block&ta_align=reward_time&ta_max=4");
    await screen.findByText(/^reward_time \(4 of 12 intervals/);
    fireEvent.click(screen.getByTitle("Hide 10"));
    screen.getByText("No intervals.");
    fireEvent.click(screen.getByTitle("Hide 0"));
    screen.getByText("No intervals (no reward_time).");
  });

  it("restores hidden groups from a link until the column changes", async () => {
    // "center" is not a value of the column, so it hides nothing.
    open("ta_groupby=side&ta_hide=left%2C+far&ta_hide=center");
    await screen.findByText("start_time (6 of 12 intervals)");
    expect(hiddenInUrl()).toContain("left, far");
    screen.getByTitle("Show left, far");

    fireEvent.click(screen.getByTitle("Hide right"));
    screen.getByText(/^All groups are hidden\./);

    fireEvent.change(screen.getByDisplayValue("side"), {
      target: { value: "block" },
    });
    await screen.findByTitle("Hide 0");
    expect(legend()).toHaveLength(3);
    expect(hiddenInUrl()).toEqual([]);
  });
});
