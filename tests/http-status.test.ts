import { describe, expect, it } from "vitest";
import { HTTP_STATUS } from "../src/shared/http-status.ts";

// @test REQ-VETO-002
// @intent 网关写出的 HTTP 状态码只有一个来源。2026-12-04 之前它们是散落在
//         server.ts / core.ts / mitm.ts 里的裸字面量，其中 502 同时表示"上游错误"
//         与"网关拒绝"——阅读时无法区分是刻意选择还是随手写的。

describe("HTTP_STATUS", () => {
  it("取值与 HTTP 语义一致", () => {
    expect(HTTP_STATUS.OK).toBe(200);
    expect(HTTP_STATUS.FORBIDDEN).toBe(403);
    expect(HTTP_STATUS.NOT_FOUND).toBe(404);
    expect(HTTP_STATUS.BAD_GATEWAY).toBe(502);
    expect(HTTP_STATUS.SERVICE_UNAVAILABLE).toBe(503);
  });

  it("冻结：运行期不可改写（状态码是契约，不是配置）", () => {
    expect(Object.isFrozen(HTTP_STATUS)).toBe(true);
  });
});
