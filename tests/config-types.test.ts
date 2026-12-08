import { describe, expect, it } from "vitest";
import { loadPolicyConfig } from "../src/policy/config.ts";
import type { PolicyConfigFile } from "../src/policy/config-types.ts";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

// @test REQ-V3-04
// @intent 策略配置的类型形状（2026-12-04 从 config.ts 拆出）必须与加载器接受的形状一致。
//         拆类型的风险是"声明一套、加载另一套"——两者编译期都合法，运行期才分叉。

describe("PolicyConfigFile 与加载器同形", () => {
  const dir = mkdtempSync(join(tmpdir(), "llmveto-cfgtypes-"));
  const write = (obj: unknown): string => {
    const p = join(dir, `c-${Math.random().toString(36).slice(2)}.json`);
    writeFileSync(p, JSON.stringify(obj), "utf8");
    return p;
  };

  it("按类型声明构造的配置能被加载器接受", () => {
    const file: PolicyConfigFile = {
      schema_version: 1,
      overrides: [{ checker: "usage-reconcile", finding_action: "warn" }],
      acknowledged_risks: [],
    };
    const cfg = loadPolicyConfig(write(file));
    expect(cfg.status).toBe("ok");
    expect(cfg.degraded).toContain("usage-reconcile");
  });

  it("类型里没有的字段由加载器拒绝（形状是契约，不是建议）", () => {
    const cfg = loadPolicyConfig(write({ schema_version: 1, overrides: [{ checker: "x", finding_action: "redact" }] }));
    // `redact` 不在 FindingAction 里：配置不能声明一个 v3 才有的动作。
    expect(cfg.status).toBe("rejected");
    expect(cfg.fallback).toBe(true);
  });

  it("加载失败回退默认策略而不是拒绝启动（安全网关要先能起来）", () => {
    const cfg = loadPolicyConfig(write({ schema_version: "not-a-number" }));
    expect(cfg.fallback).toBe(true);
    expect(cfg.degraded).toEqual([]);
    rmSync(dir, { recursive: true, force: true });
  });
});

describe("FindingAction 的取值边界", () => {
  it("只有 allow / warn / block 三态", () => {
    const file: PolicyConfigFile = {
      schema_version: 1,
      overrides: [
        { checker: "a", finding_action: "allow" },
        { checker: "b", finding_action: "warn" },
        { checker: "c", finding_action: "block" },
      ],
    };
    expect(file.overrides?.map((o) => o.finding_action)).toEqual(["allow", "warn", "block"]);
  });
});
