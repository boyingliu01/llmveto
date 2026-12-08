import { describe, expect, it } from "vitest";
import {
  DAY_MS,
  HOURS_PER_DAY,
  MINUTES_PER_HOUR,
  MS_PER_SECOND,
  SECONDS_PER_MINUTE,
} from "../src/shared/time-constants.ts";

// @test REQ-VETO-014
// @intent 时间换算常量共用一个定义。此前 `24 * 3600 * 1000` 在 audit/coverage.ts 与
//         policy/config.ts 各写一遍，两处都可能被单独改动而不被察觉。

describe("time-constants", () => {
  it("DAY_MS 等于 86 400 000 毫秒", () => {
    expect(DAY_MS).toBe(86_400_000);
  });

  it("换算因子彼此自洽（改一个而漏改其余会在这里红）", () => {
    expect(HOURS_PER_DAY * MINUTES_PER_HOUR * SECONDS_PER_MINUTE * MS_PER_SECOND).toBe(DAY_MS);
  });
});
