// @vitest-environment jsdom
import { render } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import TrialAlignedSeriesWidget from "./TrialAlignedSeriesWidget";

// jsdom has no canvas, so record the style of every line the widget strokes.
let strokes: { color: string; lineWidth: number }[] = [];

beforeEach(() => {
  strokes = [];
  const style: { [k: string]: unknown } = {};
  const context = new Proxy(style, {
    get: (target, key: string) => {
      if (key === "stroke")
        return () =>
          strokes.push({
            color: target.strokeStyle as string,
            lineWidth: target.lineWidth as number,
          });
      return key in target ? target[key] : () => {};
    },
  });
  vi.spyOn(HTMLCanvasElement.prototype, "getContext").mockReturnValue(
    context as unknown as CanvasRenderingContext2D &
      ImageBitmapRenderingContext,
  );
});
afterEach(() => vi.restoreAllMocks());

const trial = (group: string, value: number) => ({
  group,
  times: [-1, 0, 1],
  roiValues: [value, value, value],
});

describe("TrialAlignedSeriesWidget", () => {
  it("draws one mean per group when two groups share a color", () => {
    render(
      <TrialAlignedSeriesWidget
        width={300}
        height={200}
        trials={[trial("0", 1), trial("10", 5), trial("1", 3), trial("0", 2)]}
        groups={[
          { group: "0", color: "blue" },
          { group: "1", color: "red" },
          { group: "10", color: "blue" },
        ]}
        windowRange={{ start: -1, end: 1 }}
        alignmentVariableName="start_time"
        showRawTraces={false}
        perGroupStats={true}
      />,
    );
    const means = strokes.filter((s) => ["blue", "red"].includes(s.color));
    expect(means.map((s) => s.color).sort()).toEqual(["blue", "blue", "red"]);
  });
});
