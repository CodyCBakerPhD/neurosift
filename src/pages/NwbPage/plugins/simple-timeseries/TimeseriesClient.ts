import { getHdf5DatasetData, Hdf5Dataset, Hdf5Group } from "@hdf5Interface";
import {
  IrregularTimeseriesTimestampsClient,
  RegularTimeseriesTimestampsClient,
  TimeseriesTimestampsClient,
} from "@shared/TimeseriesTimestampsClient/TimeseriesTimestampsClient";

// Whether the finite timestamps ascend. Equal and NaN ones do not count as out
// of order.
const isAscending = (timestamps: ArrayLike<number>): boolean => {
  let previous = -Infinity;
  for (let i = 0; i < timestamps.length; i++) {
    const t = timestamps[i];
    if (!isFinite(t)) continue;
    if (t < previous) return false;
    previous = t;
  }
  return true;
};

// Timestamps of a series that is not stored in time order, for example several
// recordings written one after the other. Data index i means the i-th sample
// in time, and rows[i] is the row that sample is stored in. Samples without a
// finite timestamp have no place on the time axis and are left out.
class SortedTimestampsClient implements TimeseriesTimestampsClient {
  readonly rows: number[] = [];
  private times: number[];

  constructor(
    timestamps: ArrayLike<number>,
    readonly estimatedSamplingFrequency: number | undefined,
  ) {
    for (let i = 0; i < timestamps.length; i++) {
      if (isFinite(timestamps[i])) this.rows.push(i);
    }
    // The sort is stable, so equal timestamps keep their stored order.
    this.rows.sort((a, b) => timestamps[a] - timestamps[b]);
    this.times = this.rows.map((row) => timestamps[row]);
  }

  get startTime(): number {
    return this.times[0];
  }

  get endTime(): number {
    return this.times[this.times.length - 1];
  }

  // Index of the first sample at or after the given time, or of the last
  // sample when there is none. Unlike the nearest sample, this is never past
  // the first of several samples with equal timestamps.
  async getDataIndexForTime(time: number): Promise<number> {
    let lower = 0;
    let upper = this.times.length - 1;
    while (lower < upper) {
      const middle = Math.floor((lower + upper) / 2);
      if (this.times[middle] < time) lower = middle + 1;
      else upper = middle;
    }
    return lower;
  }

  async getTimestampsForDataIndices(
    i1: number,
    i2: number,
  ): Promise<Float64Array> {
    return Float64Array.from(this.times.slice(i1, i2));
  }
}

class TimeseriesClient {
  private labels?: string[];

  private constructor(
    private nwbUrl: string,
    private dataDataset: Hdf5Dataset,
    private timestampsClient: TimeseriesTimestampsClient,
    private startTimeValue: number,
    private endTimeValue: number,
    private samplingFrequencyValue: number,
    // Stored row of each sample in time order; undefined when both agree
    private sortedRows?: number[],
  ) {
    this.labels = dataDataset.attrs?.labels;
  }

  static async create(
    nwbUrl: string,
    group: Hdf5Group,
  ): Promise<TimeseriesClient> {
    const dataDataset = group.datasets.find((ds) => ds.name === "data");
    if (!dataDataset) throw new Error("No data dataset found");

    const hasTimestamps = group.datasets.some((ds) => ds.name === "timestamps");

    let timestampsClient: TimeseriesTimestampsClient;
    let sortedRows: number[] | undefined;
    if (hasTimestamps) {
      const storedClient = new IrregularTimeseriesTimestampsClient(
        nwbUrl,
        group.path,
      );
      await storedClient.initialize();
      timestampsClient = storedClient;
      // Sort only when the timestamps already read cover the whole series, so
      // that no series needs a further request. A longer one is used as stored.
      const timestamps = storedClient.initialTimestamps!;
      if (
        timestamps.length === dataDataset.shape[0] &&
        !isAscending(timestamps)
      ) {
        console.warn(
          `The timestamps of ${group.path} are not in ascending order; showing the samples sorted by time.`,
        );
        const sortedClient = new SortedTimestampsClient(
          timestamps,
          storedClient.estimatedSamplingFrequency,
        );
        timestampsClient = sortedClient;
        sortedRows = sortedClient.rows;
      }
    } else {
      const regularClient = new RegularTimeseriesTimestampsClient(
        nwbUrl,
        group.path,
      );
      await regularClient.initialize();
      timestampsClient = regularClient;
    }

    return new TimeseriesClient(
      nwbUrl,
      dataDataset,
      timestampsClient,
      timestampsClient.startTime!,
      timestampsClient.endTime!,
      timestampsClient.estimatedSamplingFrequency!,
      sortedRows,
    );
  }

  get startTime(): number {
    return this.startTimeValue;
  }

  get endTime(): number {
    return this.endTimeValue;
  }

  get duration(): number {
    return this.endTimeValue - this.startTimeValue;
  }

  get samplingFrequency(): number {
    return this.samplingFrequencyValue;
  }

  get numChannels(): number {
    const d = this.dataDataset;
    if (d.shape.length === 0) return 0;
    if (d.shape.length === 1) return 1;
    if (d.shape.length > 2)
      throw new Error("Invalid shape for timeseries data");
    return d.shape[1];
  }

  get numSamples(): number {
    const d = this.dataDataset;
    if (d.shape.length === 0) return 0;
    if (d.shape.length === 1) return d.shape[0];
    if (d.shape.length > 2)
      throw new Error("Invalid shape for timeseries data");
    return d.shape[0];
  }

  isLabeledEvents(): boolean {
    return this.labels !== undefined;
  }

  getLabels(): string[] | undefined {
    return this.labels;
  }

  private async getDataForIndices(
    iStart: number,
    iEnd: number,
    channelStart: number,
    channelEnd: number,
  ): Promise<{
    timestamps: number[];
    data: number[][]; // one for each channel
  }> {
    if (iEnd < iStart) throw new Error("iEnd must be >= iStart");
    const timestamps = await this.timestampsClient.getTimestampsForDataIndices(
      iStart,
      iEnd,
    );
    // Samples that are neighbors in time may be stored far apart, so for a
    // sorted series read the block of rows that holds all of them.
    const rows = this.sortedRows?.slice(iStart, iEnd);
    const rowStart = rows ? Math.min(...rows) : iStart;
    const rowEnd = rows ? Math.max(...rows) + 1 : iEnd;
    const data = await getHdf5DatasetData(this.nwbUrl, this.dataDataset.path, {
      slice: [
        [rowStart, rowEnd],
        [channelStart, channelEnd],
      ],
    });
    if (!data) throw new Error("Unable to get data");
    if (!timestamps) throw new Error("Unable to get timestamps");

    // Apply conversion and offset from dataset attributes
    let conversion = this.dataDataset.attrs?.conversion ?? 1;
    if (isNaN(conversion)) conversion = 1;
    let offset = this.dataDataset.attrs?.offset ?? 0;
    if (isNaN(offset)) offset = 0;

    const data2: number[][] = [];
    // first fill it with zeros
    for (let i = 0; i < channelEnd - channelStart; i++) {
      data2.push(new Array(iEnd - iStart).fill(0));
    }
    // need to transpose the data
    for (let i = 0; i < iEnd - iStart; i++) {
      const row = rows ? rows[i] - rowStart : i;
      for (let j = 0; j < channelEnd - channelStart; j++) {
        data2[j][i] =
          data[row * (channelEnd - channelStart) + j] * conversion + offset;
      }
    }
    return {
      data: data2,
      timestamps: Array.from(timestamps),
    };
  }

  async getDataForTimeRange(
    tStart: number,
    tEnd: number,
    channelStart: number,
    channelEnd: number,
  ) {
    if (tStart > tEnd) throw new Error("tStart must be <= tEnd");
    // getDataIndexForTime returns the index of the sample nearest to the
    // requested time, which may lie on either side of it. Load one sample
    // past the nearest-to-tEnd index (it may itself be before tEnd) and then
    // keep exactly the samples whose timestamps fall in [tStart, tEnd).
    const iStart = await this.timestampsClient.getDataIndexForTime(tStart);
    const iEnd = await this.timestampsClient.getDataIndexForTime(tEnd);
    if (iStart > iEnd) {
      console.warn(
        "iStart must be <= iEnd: Timestamps are probably not sorted",
        {
          tStart,
          tEnd,
          iStart,
          iEnd,
        },
      );
      return {
        timestamps: [],
        data: [],
      };
    }
    const iEndInclusive = Math.min(iEnd + 1, this.numSamples);
    const loaded = await this.getDataForIndices(
      iStart,
      iEndInclusive,
      channelStart,
      channelEnd,
    );
    return trimToTimeRange(loaded, tStart, tEnd);
  }
}

// Keep only the samples whose timestamp lies in [tStart, tEnd).
export const trimToTimeRange = (
  loaded: { timestamps: number[]; data: number[][] },
  tStart: number,
  tEnd: number,
): { timestamps: number[]; data: number[][] } => {
  const keep: number[] = [];
  for (let k = 0; k < loaded.timestamps.length; k++) {
    const t = loaded.timestamps[k];
    if (t >= tStart && t < tEnd) keep.push(k);
  }
  if (keep.length === loaded.timestamps.length) return loaded;
  return {
    timestamps: keep.map((k) => loaded.timestamps[k]),
    data: loaded.data.map((channel) => keep.map((k) => channel[k])),
  };
};

interface TimeseriesChunk {
  startTime: number;
  endTime: number;
  startChannel: number;
  endChannel: number;
  timestamps: number[];
  data: number[][];
}

// export const ChunkedTimeseriesClient = TimeseriesClient;

export class ChunkedTimeseriesClient {
  private chunks: Map<string, TimeseriesChunk> = new Map();

  private constructor(
    private client: TimeseriesClient,
    public chunkSizeSec: number,
    private chunkSizeNumChannels: number,
  ) {}

  static async create(
    nwbUrl: string,
    group: Hdf5Group,
    {
      chunkSizeSec,
      minSamplesPerChunk,
      chunkSizeNumChannels,
    }: {
      chunkSizeSec?: number;
      // Lengthen the chunks of a slowly sampled series, to whole seconds, so
      // that each one holds about this many samples
      minSamplesPerChunk?: number;
      chunkSizeNumChannels?: number;
    },
  ): Promise<ChunkedTimeseriesClient> {
    const client = await TimeseriesClient.create(nwbUrl, group);
    if (chunkSizeSec === undefined) {
      const estSamplingFreq = client.samplingFrequency;
      if (estSamplingFreq === 0) {
        throw new Error("Unable to determine sampling frequency");
      }
      const numChannels = client.numChannels;
      const chunkSizeMsec = Math.ceil(
        // warning: if this is too large, I've notice some problems with the ChunkedTimeseriesClient
        (1000 * 1e5) / estSamplingFreq / numChannels,
      );
      chunkSizeSec = chunkSizeMsec / 1000;
    }
    if (minSamplesPerChunk !== undefined) {
      // A rate estimated from timestamps can be slightly too low; the 0.01 s
      // keeps that from adding a whole second.
      chunkSizeSec = Math.max(
        chunkSizeSec,
        Math.ceil(minSamplesPerChunk / client.samplingFrequency - 0.01),
      );
    }
    if (chunkSizeNumChannels === undefined) {
      chunkSizeNumChannels = 8;
    }
    return new ChunkedTimeseriesClient(
      client,
      chunkSizeSec,
      chunkSizeNumChannels,
    );
  }

  private getChunkTimeIndex(time: number): number {
    return Math.floor(time / this.chunkSizeSec);
  }

  // Index of the last chunk touched by a half-open range ending at tEnd. A
  // range that ends exactly on a chunk boundary does not touch the chunk
  // that starts there.
  private getLastChunkTimeIndex(tStart: number, tEnd: number): number {
    return Math.max(
      this.getChunkTimeIndex(tStart),
      Math.ceil(tEnd / this.chunkSizeSec) - 1,
    );
  }

  private getChunkChannelIndex(channel: number): number {
    return Math.floor(channel / this.chunkSizeNumChannels);
  }

  private getLastChunkChannelIndex(
    channelStart: number,
    channelEnd: number,
  ): number {
    return Math.max(
      this.getChunkChannelIndex(channelStart),
      this.getChunkChannelIndex(channelEnd - 1),
    );
  }

  private async loadChunk(
    chunkIndex: number,
    channelIndex: number,
  ): Promise<TimeseriesChunk> {
    const chunkKey = `${chunkIndex}-${channelIndex}`;
    if (this.chunks.has(chunkKey)) {
      return this.chunks.get(chunkKey)!;
    }

    const startTime = chunkIndex * this.chunkSizeSec;
    const endTime = (chunkIndex + 1) * this.chunkSizeSec;
    const startChannel = channelIndex * this.chunkSizeNumChannels;
    const endChannel = Math.min(
      (channelIndex + 1) * this.chunkSizeNumChannels,
      this.numChannels,
    );

    const result = await this.client.getDataForTimeRange(
      startTime,
      endTime,
      startChannel,
      endChannel,
    );

    const chunk: TimeseriesChunk = {
      startTime,
      endTime,
      startChannel,
      endChannel,
      timestamps: result.timestamps,
      data: result.data,
    };

    this.chunks.set(chunkKey, chunk);
    return chunk;
  }

  private async ensureChunksLoaded(
    startChunkIndex: number,
    endChunkIndex: number,
    startChannelIndex: number,
    endChannelIndex: number,
  ) {
    const promises: Promise<TimeseriesChunk>[] = [];

    for (let i = startChunkIndex; i <= endChunkIndex; i++) {
      for (let j = startChannelIndex; j <= endChannelIndex; j++) {
        const chunkKey = `${i}-${j}`;
        if (!this.chunks.has(chunkKey)) {
          promises.push(this.loadChunk(i, j));
        }
      }
    }

    await Promise.all(promises);
  }

  async getDataForTimeRange(
    tStart: number,
    tEnd: number,
    channelStart: number,
    channelEnd: number,
  ) {
    const startChunkIndex = this.getChunkTimeIndex(tStart);
    const endChunkIndex = this.getLastChunkTimeIndex(tStart, tEnd);
    const startChannelIndex = this.getChunkChannelIndex(channelStart);
    const endChannelIndex = this.getLastChunkChannelIndex(
      channelStart,
      channelEnd,
    );

    await this.ensureChunksLoaded(
      startChunkIndex,
      endChunkIndex,
      startChannelIndex,
      endChannelIndex,
    );

    const timestamps: number[] = [];
    const data: number[][] = [];
    for (let m = channelStart; m < channelEnd; m++) {
      data.push([]);
    }

    // let's go through the chunks and fill in the data
    for (let i = startChunkIndex; i <= endChunkIndex; i++) {
      for (let j = startChannelIndex; j <= endChannelIndex; j++) {
        const chunkKey = `${i}-${j}`;
        const chunk = this.chunks.get(chunkKey)!;
        // Each sample belongs to exactly one chunk by its timestamp, so
        // restrict to this chunk's own interval as well as the request.
        const tStartChunk = Math.max(tStart, chunk.startTime);
        const tEndChunk = Math.min(tEnd, chunk.endTime);
        const timeIndsToUse = [];
        for (let k = 0; k < chunk.timestamps.length; k++) {
          if (
            chunk.timestamps[k] >= tStartChunk &&
            chunk.timestamps[k] < tEndChunk
          ) {
            timeIndsToUse.push(k);
          }
        }
        // if this is the first channel, let's fill in the timestamps
        if (j === startChannelIndex) {
          for (const k of timeIndsToUse) {
            timestamps.push(chunk.timestamps[k]);
          }
        }
        for (let m = channelStart; m < channelEnd; m++) {
          const m2 = m - chunk.startChannel;
          if (0 <= m2 && m2 < chunk.data.length) {
            const data2 = chunk.data[m2];
            for (const k of timeIndsToUse) {
              data[m - channelStart].push(data2[k]);
            }
          }
        }
      }
    }

    return {
      timestamps,
      data,
    };
  }

  get startTime(): number {
    return this.client.startTime;
  }

  get endTime(): number {
    return this.client.endTime;
  }

  get duration(): number {
    return this.client.endTime - this.client.startTime;
  }

  get samplingFrequency(): number {
    return this.client.samplingFrequency;
  }

  get numChannels(): number {
    return this.client.numChannels;
  }

  get numSamples(): number {
    return this.client.numSamples;
  }

  isLabeledEvents(): boolean {
    return this.client.isLabeledEvents();
  }

  getLabels(): string[] | undefined {
    return this.client.getLabels();
  }
}

export default TimeseriesClient;
