import { describe, expect, it } from "vitest";
import { sortGroupValues } from "./sortGroupValues";

describe("sortGroupValues", () => {
  it("sorts a column of integers by value", () => {
    expect(sortGroupValues(["0", "1", "10", "11", "2", "3"])).toEqual([
      "0",
      "1",
      "2",
      "3",
      "10",
      "11",
    ]);
  });

  it("sorts decimals and negative numbers by value", () => {
    expect(sortGroupValues(["100", "6.25", "0", "25", "12.5"])).toEqual([
      "0",
      "6.25",
      "12.5",
      "25",
      "100",
    ]);
    expect(sortGroupValues(["0.5", "0.25", "-0.25", "-1", "1e-7"])).toEqual([
      "-1",
      "-0.25",
      "1e-7",
      "0.25",
      "0.5",
    ]);
  });

  it("still sorts a column with infinities by value", () => {
    expect(
      sortGroupValues(["Infinity", "0.5", "0.25", "-Infinity", "-1"]),
    ).toEqual(["-Infinity", "-1", "0.25", "0.5", "Infinity"]);
  });

  it("tells apart integers too large for a double", () => {
    expect(sortGroupValues(["9007199254740993", "9007199254740992"])).toEqual([
      "9007199254740992",
      "9007199254740993",
    ]);
  });

  it("puts missing values last and keeps the rest numeric", () => {
    expect(sortGroupValues(["NaN", "10", "", "2", "-1"])).toEqual([
      "-1",
      "2",
      "10",
      "",
      "NaN",
    ]);
    expect(sortGroupValues(["", "right", "NaN", "left"])).toEqual([
      "left",
      "right",
      "",
      "NaN",
    ]);
  });

  it("sorts text naturally", () => {
    expect(sortGroupValues(["trial10", "trial2", "trial1"])).toEqual([
      "trial1",
      "trial2",
      "trial10",
    ]);
    expect(sortGroupValues(["True", "False"])).toEqual(["False", "True"]);
    expect(sortGroupValues(["none", "10", "2"])).toEqual(["2", "10", "none"]);
  });

  it("sorts decimals by value in a column that also has text", () => {
    expect(sortGroupValues(["None", "0.5", "0.25", "0.125"])).toEqual([
      "0.125",
      "0.25",
      "0.5",
      "None",
    ]);
    expect(sortGroupValues(["0.5 Hz", "0.25 Hz", "0.125 Hz"])).toEqual([
      "0.125 Hz",
      "0.25 Hz",
      "0.5 Hz",
    ]);
    expect(sortGroupValues(["0 dB", "-5 dB", "-10 dB"])).toEqual([
      "-10 dB",
      "-5 dB",
      "0 dB",
    ]);
  });

  it("returns the values unchanged, in a new array", () => {
    const values = ["10", "2.0", " 1"];
    expect(sortGroupValues(values)).toEqual([" 1", "2.0", "10"]);
    expect(values).toEqual(["10", "2.0", " 1"]);
  });
});
