import { describe, expect, it } from "vitest";
import {
  MANAGED_WRITE_CONFIRM_ENV,
  managedWriteConfirmed,
  requireManagedWriteConfirmation,
} from "../src/adapters/managed-write-confirm.ts";

// @test REQ-VETO-009
// @intent 受管写盘的显式确认（2026-12-04 从 config-io.ts 拆出）。
//         这是"用户手工改的端点不会被命令顺手改回去"那条约定的执行点：
//         失败方向必须是"不写"，因此未确认必须抛错而不是静默跳过。

describe("managedWriteConfirmed", () => {
  it("只有字面量 1 算确认（其它真值不算）", () => {
    expect(managedWriteConfirmed({ [MANAGED_WRITE_CONFIRM_ENV]: "1" })).toBe(true);
    for (const v of ["0", "true", "yes", "", undefined]) {
      expect(managedWriteConfirmed({ [MANAGED_WRITE_CONFIRM_ENV]: v }), String(v)).toBe(false);
    }
  });
});

describe("requireManagedWriteConfirmation", () => {
  it("已确认时不抛", () => {
    expect(() => requireManagedWriteConfirmation({ [MANAGED_WRITE_CONFIRM_ENV]: "1" })).not.toThrow();
  });

  it("未确认时抛错，且消息里给出该设哪个变量", () => {
    expect(() => requireManagedWriteConfirmation({})).toThrow(MANAGED_WRITE_CONFIRM_ENV);
  });
});
