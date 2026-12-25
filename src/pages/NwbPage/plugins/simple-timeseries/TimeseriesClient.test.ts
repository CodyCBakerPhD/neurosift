import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

// An in-memory stand-in for the HDF5 interface: each dataset is a flat
// row-major array with a shape and attributes, and slices return the
// flattened rectangle, which is what the real interface returns.
type FakeDataset = {
  shape: number[];
  attrs: { [key: string]: unknown };
  values: number[] | number;
};
const datasets: { [path: string]: FakeDataset } = {};
const dataRequests: { path: string; slice?: [number, number][] }[] = [];

const sliceDataset = (ds: FakeDataset, slice?: [number, number][]) => {
  if (typeof ds.values === "number") return ds.values;
  if (!slice || slice.length === 0) return Float64Array.from(ds.values);
  const [i1, i2] = slice[0];
  if (ds.shape.length === 1) {
    return Float64Array.from(ds.values.slice(i1, i2));
  }
  const nCols = ds.shape[1];
  const [j1, j2] = slice.length > 1 ? slice[1] : [0, nCols];
  const out: number[] = [];
  for (let i = i1; i < i2; i++) {
    for (let j = j1; j < j2; j++) out.push(ds.values[i * nCols + j]);
  }
  return Float64Array.from(out);
};

vi.mock("@hdf5Interface", () => ({
  getHdf5Dataset: async (_url: string, path: string) => {
    const ds = datasets[path];
    if (!ds) return undefined;
    return {
      name: path.split("/").pop(),
      path,
      shape: ds.shape,
      dtype: "<f8",
      attrs: ds.attrs,
    };
  },
  getHdf5DatasetData: async (
    _url: string,
    path: string,
    o: { slice?: [number, number][] },
  ) => {
    const ds = datasets[path];
    if (!ds) return undefined;
    dataRequests.push({ path, slice: o.slice });
    return sliceDataset(ds, o.slice);
  },
  getHdf5Group: async (_url: string, path: string) => ({
    path,
    subgroups: [],
    datasets: Object.keys(datasets)
      .filter((p) => p.startsWith(path + "/"))
      .map((p) => ({ name: p.slice(path.length + 1), path: p })),
    attrs: {},
  }),
  useHdf5Group: () => undefined,
}));

const { ChunkedTimeseriesClient } = await import("./TimeseriesClient");

const group = (path: string) =>
  ({
    path,
    subgroups: [],
    datasets: Object.keys(datasets)
      .filter((p) => p.startsWith(path + "/"))
      .map((p) => ({
        name: p.slice(path.length + 1),
        path: p,
        shape: datasets[p].shape,
        dtype: "<f8",
        attrs: datasets[p].attrs,
      })),
    attrs: {},
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
  }) as any;

const reset = () => {
  for (const k of Object.keys(datasets)) delete datasets[k];
  dataRequests.length = 0;
};

// A regular series at 10 Hz starting at t = 0 with 25 samples, so the
// timestamps are 0, 0.1, ..., 2.4 and the series ends at 2.5. Two channels;
// channel c sample i holds 100 * c + i.
const setupRegular = (numChannels = 2, numSamples = 25) => {
  reset();
  const values: number[] = [];
  for (let i = 0; i < numSamples; i++) {
    for (let c = 0; c < numChannels; c++) values.push(100 * c + i);
  }
  datasets["/acq/ts/data"] = {
    shape: [numSamples, numChannels],
    attrs: { conversion: 1, offset: 0 },
    values,
  };
  datasets["/acq/ts/starting_time"] = {
    shape: [],
    attrs: { rate: 10 },
    values: 0,
  };
};

// An irregular series with hand-picked timestamps around chunk boundaries.
const irregularTimes = [0.05, 0.3, 0.98, 1.0, 1.01, 1.99, 2.5];
const setupIrregular = () => {
  reset();
  datasets["/acq/irr/data"] = {
    shape: [irregularTimes.length, 1],
    attrs: {},
    values: irregularTimes.map((_, i) => i),
  };
  datasets["/acq/irr/timestamps"] = {
    shape: [irregularTimes.length],
    attrs: {},
    values: irregularTimes,
  };
};

const expectedRegularTimes = (t1: number, t2: number) => {
  const out: number[] = [];
  for (let i = 0; i < 25; i++) {
    const t = i / 10;
    if (t >= t1 && t < t2) out.push(t);
  }
  return out;
};

describe("ChunkedTimeseriesClient with a regular series", () => {
  beforeEach(() => setupRegular());

  it("returns every sample of the series including the last one", async () => {
    const client = await ChunkedTimeseriesClient.create("u", group("/acq/ts"), {
      chunkSizeSec: 1,
    });
    const { timestamps, data } = await client.getDataForTimeRange(0, 2.5, 0, 2);
    expect(timestamps.map((t) => +t.toFixed(6))).toEqual(
      expectedRegularTimes(0, 2.5),
    );
    expect(timestamps).toHaveLength(25);
    expect(data[0]).toEqual(Array.from({ length: 25 }, (_, i) => i));
    expect(data[1]).toEqual(Array.from({ length: 25 }, (_, i) => 100 + i));
  });

  it("keeps the sample just below a chunk boundary", async () => {
    const client = await ChunkedTimeseriesClient.create("u", group("/acq/ts"), {
      chunkSizeSec: 1,
    });
    // 0.94 is nearer to sample 9 (t = 0.9) than to sample 10, so a loader
    // that treats the nearest index as an exclusive bound drops t = 0.9.
    const { timestamps } = await client.getDataForTimeRange(0, 0.94, 0, 2);
    expect(timestamps.map((t) => +t.toFixed(6))).toEqual(
      expectedRegularTimes(0, 0.94),
    );
  });

  it("does not duplicate samples across chunk boundaries", async () => {
    const client = await ChunkedTimeseriesClient.create("u", group("/acq/ts"), {
      chunkSizeSec: 1,
    });
    const { timestamps, data } = await client.getDataForTimeRange(
      0.5,
      2.05,
      0,
      2,
    );
    const rounded = timestamps.map((t) => +t.toFixed(6));
    expect(rounded).toEqual(expectedRegularTimes(0.5, 2.05));
    expect(new Set(rounded).size).toBe(rounded.length);
    expect(data[0]).toEqual(rounded.map((t) => Math.round(t * 10)));
  });

  it("returns the same samples whether a range is loaded at once or in pieces", async () => {
    const whole = await ChunkedTimeseriesClient.create("u", group("/acq/ts"), {
      chunkSizeSec: 1,
    });
    const all = await whole.getDataForTimeRange(0, 2.5, 0, 2);
    const pieces = await ChunkedTimeseriesClient.create("u", group("/acq/ts"), {
      chunkSizeSec: 1,
    });
    const a = await pieces.getDataForTimeRange(0, 0.95, 0, 2);
    const b = await pieces.getDataForTimeRange(0.95, 1.7, 0, 2);
    const c = await pieces.getDataForTimeRange(1.7, 2.5, 0, 2);
    expect([...a.timestamps, ...b.timestamps, ...c.timestamps]).toEqual(
      all.timestamps,
    );
    expect([...a.data[1], ...b.data[1], ...c.data[1]]).toEqual(all.data[1]);
  });

  it("does not load a chunk that starts exactly at the end of the range", async () => {
    const client = await ChunkedTimeseriesClient.create("u", group("/acq/ts"), {
      chunkSizeSec: 1,
    });
    dataRequests.length = 0;
    await client.getDataForTimeRange(0, 1, 0, 2);
    const dataSlices = dataRequests
      .filter((r) => r.path === "/acq/ts/data")
      .map((r) => r.slice![0]);
    expect(dataSlices).toHaveLength(1);
  });

  it("does not load an extra channel chunk when the channel range ends on a boundary", async () => {
    setupRegular(8);
    const client = await ChunkedTimeseriesClient.create("u", group("/acq/ts"), {
      chunkSizeSec: 1,
      chunkSizeNumChannels: 8,
    });
    dataRequests.length = 0;
    const { data } = await client.getDataForTimeRange(0, 1, 0, 8);
    expect(data).toHaveLength(8);
    const channelSlices = dataRequests
      .filter((r) => r.path === "/acq/ts/data")
      .map((r) => r.slice![1]);
    expect(channelSlices).toEqual([[0, 8]]);
  });
});

describe("ChunkedTimeseriesClient with an irregular series", () => {
  beforeEach(() => setupIrregular());

  it("returns every timestamp including the last one", async () => {
    const client = await ChunkedTimeseriesClient.create(
      "u",
      group("/acq/irr"),
      { chunkSizeSec: 1 },
    );
    const { timestamps, data } = await client.getDataForTimeRange(0, 3, 0, 1);
    expect(timestamps).toEqual(irregularTimes);
    expect(data[0]).toEqual([0, 1, 2, 3, 4, 5, 6]);
  });

  it("keeps a sample that is nearest to but below the end of the range", async () => {
    const client = await ChunkedTimeseriesClient.create(
      "u",
      group("/acq/irr"),
      { chunkSizeSec: 1 },
    );
    const { timestamps } = await client.getDataForTimeRange(0.5, 1.995, 0, 1);
    expect(timestamps).toEqual([0.98, 1.0, 1.01, 1.99]);
  });
});

// A series with explicit timestamps; row i of channel c holds 1000 * c + i, so
// every value tells which stored row it was read from.
const setupTimestamps = (
  times: number[],
  {
    numChannels = 1,
    attrs = {},
  }: { numChannels?: number; attrs?: { [key: string]: unknown } } = {},
) => {
  reset();
  const values: number[] = [];
  for (let i = 0; i < times.length; i++) {
    for (let c = 0; c < numChannels; c++) values.push(1000 * c + i);
  }
  datasets["/acq/t/data"] = {
    // A single channel is stored as a 1D dataset
    shape: numChannels === 1 ? [times.length] : [times.length, numChannels],
    attrs,
    values,
  };
  datasets["/acq/t/timestamps"] = {
    shape: [times.length],
    attrs: {},
    values: times,
  };
};

const times = (n: number, start: number, step: number) =>
  Array.from({ length: n }, (_, i) => start + i * step);

const dataSlices = () =>
  dataRequests
    .filter((r) => r.path.endsWith("/data"))
    .map((r) => r.slice!.map((s) => [...s]));

describe("ChunkedTimeseriesClient with the default chunk length", () => {
  it("loads the first window of a very slow series in a few requests", async () => {
    // One sample every 5 minutes: at 1 s per chunk this window has 450,000
    setupTimestamps(times(3637, 0, 300));
    const client = await ChunkedTimeseriesClient.create(
      "u",
      group("/acq/t"),
      {},
    );
    expect(client.chunkSizeSec).toBe(300000);
    const { timestamps, data } = await client.getDataForTimeRange(
      0,
      1500 / client.samplingFrequency,
      0,
      1,
    );
    expect(timestamps).toEqual(times(1500, 0, 300));
    expect(data[0]).toEqual(times(1500, 0, 1));
    expect(dataSlices()).toHaveLength(2);
  });

  it("also applies to a slow series with a starting time and a rate", async () => {
    setupRegular(1, 5000);
    datasets["/acq/ts/starting_time"].attrs.rate = 0.3;
    const client = await ChunkedTimeseriesClient.create(
      "u",
      group("/acq/ts"),
      {},
    );
    // 1000 samples take 3333.3 s
    expect(client.chunkSizeSec).toBe(3334);
  });

  it.each([1000, 30000])("keeps 1 s chunks at %i Hz", async (rate) => {
    setupRegular(1, 100);
    datasets["/acq/ts/starting_time"].attrs.rate = rate;
    const client = await ChunkedTimeseriesClient.create(
      "u",
      group("/acq/ts"),
      {},
    );
    expect(client.chunkSizeSec).toBe(1);
  });

  it("keeps 1 s chunks when the rate estimated for a 1 kHz series is slightly low", async () => {
    setupTimestamps(times(2000, 5000, 0.001));
    const client = await ChunkedTimeseriesClient.create(
      "u",
      group("/acq/t"),
      {},
    );
    expect(client.samplingFrequency).not.toBe(1000);
    expect(client.samplingFrequency).toBeCloseTo(1000, 3);
    expect(client.chunkSizeSec).toBe(1);
  });

  it("keeps a given chunk length", async () => {
    setupTimestamps(times(10, 0, 300));
    const client = await ChunkedTimeseriesClient.create("u", group("/acq/t"), {
      chunkSizeSec: 7,
    });
    expect(client.chunkSizeSec).toBe(7);
  });
});

describe("ChunkedTimeseriesClient with timestamps out of order", () => {
  let warn: ReturnType<typeof vi.spyOn>;
  beforeEach(() => {
    warn = vi.spyOn(console, "warn").mockImplementation(() => {});
  });
  afterEach(() => warn.mockRestore());

  const create = () => ChunkedTimeseriesClient.create("u", group("/acq/t"), {});

  // The timestamps of /acquisition/GlucoseLevel in asset
  // ae818a60-a1ee-4189-86cf-1e88b3ffd2df of dandiset 000233: recordings stored
  // out of time order, each ending with one sample after a gap.
  const recordings = [
    ...[...times(660, 0, 300), 253140],
    ...[...times(665, -854040, 300), -624180],
    ...[...times(685, 254280, 300), 496080],
    ...[...times(1623, -618840, 300), -97260],
  ];
  const storedRows = (start: number, end: number) =>
    times(end - start, start, 1);
  const rowsInTimeOrder = [
    ...storedRows(661, 1327),
    ...storedRows(2013, 3637),
    ...storedRows(0, 661),
    ...storedRows(1327, 2013),
  ];

  it("returns the samples of every channel sorted by time", async () => {
    setupTimestamps(recordings, {
      numChannels: 2,
      attrs: { conversion: 2, offset: 1 },
    });
    const client = await create();
    expect(client.numSamples).toBe(3637);
    expect(client.startTime).toBe(-854040);
    expect(client.endTime).toBe(496080);
    expect(client.duration).toBe(1350120);
    expect(client.samplingFrequency).toBe(1 / 300);
    expect(warn).toHaveBeenCalledTimes(1);
    expect(warn.mock.calls[0][0]).toContain(
      "The timestamps of /acq/t are not in ascending order",
    );

    dataRequests.length = 0;
    const { timestamps, data } = await client.getDataForTimeRange(
      -854040,
      496081,
      0,
      2,
    );
    expect(timestamps).toEqual([...recordings].sort((a, b) => a - b));
    expect(data[0]).toEqual(rowsInTimeOrder.map((row) => 2 * row + 1));
    expect(data[1]).toEqual(rowsInTimeOrder.map((row) => 2 * (1000 + row) + 1));
    // One request per chunk of 300,000 s
    expect(dataRequests).toHaveLength(5);
  });

  it("returns part of the range, across the end of a recording", async () => {
    setupTimestamps(recordings);
    const client = await create();
    const { timestamps, data } = await client.getDataForTimeRange(
      -624200,
      -618000,
      0,
      1,
    );
    expect(timestamps).toEqual([-624180, -618840, -618540, -618240]);
    expect(data).toEqual([[1326, 2013, 2014, 2015]]);
  });

  it("reads only the channels asked for", async () => {
    setupTimestamps([5, 6, 1, 2], { numChannels: 10 });
    const client = await create();
    const { timestamps, data } = await client.getDataForTimeRange(0, 7, 8, 10);
    expect(timestamps).toEqual([1, 2, 5, 6]);
    expect(data).toEqual([
      [8002, 8003, 8000, 8001],
      [9002, 9003, 9000, 9001],
    ]);
    expect(dataSlices()).toEqual([
      [
        [0, 4],
        [8, 10],
      ],
    ]);
  });

  it("returns nothing for a range without samples", async () => {
    setupTimestamps(recordings);
    const client = await create();
    for (const [t1, t2] of [
      [200000, 250000], // a gap between two samples
      [-900000, -854040], // before the first sample
      [496081, 600000], // after the last one
    ]) {
      const { timestamps, data } = await client.getDataForTimeRange(
        t1,
        t2,
        0,
        1,
      );
      expect(timestamps).toEqual([]);
      expect(data).toEqual([[]]);
    }
  });

  it("keeps equal timestamps in their stored order", async () => {
    setupTimestamps([4, 5, 5, 5, 6, 1, 2, 5]);
    const client = await create();
    const all = await client.getDataForTimeRange(0, 7, 0, 1);
    expect(all.timestamps).toEqual([1, 2, 4, 5, 5, 5, 5, 6]);
    expect(all.data).toEqual([[5, 6, 0, 1, 2, 3, 7, 4]]);
    // A chunk that starts at the repeated time holds all of them
    const chunked = await ChunkedTimeseriesClient.create("u", group("/acq/t"), {
      chunkSizeSec: 5,
    });
    const part = await chunked.getDataForTimeRange(5, 6, 0, 1);
    expect(part.data).toEqual([[1, 2, 3, 7]]);
  });

  it("leaves out samples with a NaN timestamp", async () => {
    setupTimestamps([NaN, 5, 6, NaN, 1, 2, NaN]);
    const client = await create();
    expect(client.startTime).toBe(1);
    expect(client.endTime).toBe(6);
    const { timestamps, data } = await client.getDataForTimeRange(0, 7, 0, 1);
    expect(timestamps).toEqual([1, 2, 5, 6]);
    expect(data).toEqual([[4, 5, 1, 2]]);
  });

  it("sorts a series stored newest first and keeps its sampling rate", async () => {
    setupTimestamps(times(3637, 0, 300).reverse());
    const client = await create();
    expect(client.startTime).toBe(0);
    expect(client.endTime).toBe(3636 * 300);
    expect(client.samplingFrequency).toBe(1 / 300);
    const { timestamps, data } = await client.getDataForTimeRange(
      0,
      1500 / client.samplingFrequency,
      0,
      1,
    );
    expect(timestamps).toEqual(times(1500, 0, 300));
    expect(data[0]).toEqual(times(1500, 3636, -1));
  });

  it("sorts a series of two samples", async () => {
    setupTimestamps([3, 1]);
    const client = await create();
    expect(client.startTime).toBe(1);
    expect(client.endTime).toBe(3);
    expect(client.samplingFrequency).toBe(0.5);
    const { timestamps, data } = await client.getDataForTimeRange(1, 4, 0, 1);
    expect(timestamps).toEqual([1, 3]);
    expect(data).toEqual([[1, 0]]);
  });

  it.each([
    ["ascending", [0, 1, 2, 3, 4]],
    ["repeated", [0, 0.5, 0.5, 0.5, 2]],
    ["partly NaN", [0, 1, NaN, 3, NaN]],
    ["a single sample", [2]],
  ])("reads a series in time order as it is stored: %s", async (_, t) => {
    setupTimestamps(t);
    const client = await create();
    // The requests of IrregularTimeseriesTimestampsClient.initialize
    expect(dataRequests).toEqual([
      { path: "/acq/t/timestamps", slice: [[0, t.length]] },
      { path: "/acq/t/timestamps", slice: [[0, t.length]] },
    ]);
    expect(client.startTime).toBe(t[0]);
    expect(client.endTime).toBe(t.filter((x) => !isNaN(x)).pop());
    const { timestamps } = await client.getDataForTimeRange(0, 5, 0, 1);
    expect(timestamps).toEqual(t.filter((x) => !isNaN(x)));
    expect(warn).not.toHaveBeenCalled();
  });

  it("leaves a series of more than 10,000 samples as it is stored", async () => {
    setupTimestamps([...times(6000, 6000, 1), ...times(6000, 0, 1)]);
    const client = await create();
    expect(client.startTime).toBe(6000);
    expect(client.endTime).toBe(5999);
    // Opening it still takes no long read and few requests
    expect(
      dataRequests.map((r) => r.slice![0]).filter(([a, b]) => b - a > 10000),
    ).toEqual([]);
    await client.getDataForTimeRange(6000, 7500, 0, 1);
    expect(dataSlices().length).toBeLessThanOrEqual(2);
  });
});
