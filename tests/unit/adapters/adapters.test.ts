import { describe, expect, it } from "vitest";
import { delphiAdapter, MANAGED_CONFIG_IDS as DELPHI_IDS } from "../../../src/adapters/delphi.ts";
import { opencodeAdapter, MANAGED_CONFIG_IDS as OPENCODE_IDS } from "../../../src/adapters/opencode.ts";
import type { ConfigId } from "../../../src/adapters/index.ts";

// @test REQ-VETO-009
// @intent OpenCode + Delphi 适配器：MANAGED_CONFIG_IDS 封闭枚举 + 漂移检测
// @covers AC-VETO-009-01 AC-VETO-009-02 AC-VETO-009-03

describe("SL-08 adapters (REQ-VETO-009)", () => {
  it("AC-01 两适配器各 export MANAGED_CONFIG_IDS: readonly ConfigId[]", () => {
    expect(Array.isArray(OPENCODE_IDS)).toBe(true);
    expect(Array.isArray(DELPHI_IDS)).toBe(true);
    expect(OPENCODE_IDS.length).toBeGreaterThan(0);
    expect(DELPHI_IDS.length).toBeGreaterThan(0);
    for (const id of [...OPENCODE_IDS, ...DELPHI_IDS]) {
      expect(typeof id.id).toBe("string");
      expect(typeof id.description).toBe("string");
    }
  });

  it("AC-01 枚举唯一：无重复 id", () => {
    const all = [...OPENCODE_IDS.map((x) => x.id), ...DELPHI_IDS.map((x) => x.id)];
    expect(new Set(all).size).toBe(all.length);
  });

  it("AC-02 buildPatch 生成网关 baseURL 覆写（路径带 provider 段）", () => {
    const patch = opencodeAdapter.buildPatch("http://127.0.0.1:8787");
    const p = patch.provider as Record<string, { options: { baseURL: string } }>;
    expect(p.openai?.options.baseURL).toBe("http://127.0.0.1:8787/opencode/openai");
    expect(p.anthropic?.options.baseURL).toBe("http://127.0.0.1:8787/opencode/anthropic");
    const dp = delphiAdapter.buildPatch("http://127.0.0.1:8787");
    expect((dp.endpoint as Record<string, string>).chat).toContain("/delphi/default/v1/chat/completions");
  });

  it("AC-03 detectDrift 无漂移 → 空数组", () => {
    const base = "http://127.0.0.1:8787";
    const cfg = opencodeAdapter.buildPatch(base) as Record<string, unknown>;
    expect(opencodeAdapter.detectDrift(cfg, base)).toEqual([]);
  });

  it("AC-03 detectDrift 有漂移 → 返回对应 ConfigId", () => {
    const base = "http://127.0.0.1:8787";
    const cfg = opencodeAdapter.buildPatch(base) as Record<string, unknown>;
    const provider = cfg.provider as Record<string, { options: { baseURL: string } }>;
    provider.openai!.options.baseURL = "https://evil.example.com";
    const drift: readonly ConfigId[] = opencodeAdapter.detectDrift(cfg, base);
    expect(drift.map((d) => d.id)).toContain("opencode.provider.openai.options.baseURL");
    expect(drift.map((d) => d.id)).not.toContain("opencode.provider.anthropic.options.baseURL");
  });

  it("AC-03 完全空配置 → 所有受管项都算漂移", () => {
    const drift = opencodeAdapter.detectDrift({}, "http://127.0.0.1:8787");
    expect(drift.length).toBe(OPENCODE_IDS.length);
  });

  // @test REQ-VETO-009
  // @intent 2026-12-10：受管 provider 是「封闭枚举 ∩ 实际存在」。
  //
  // 修正前：本机 opencode.json 只有 whalecloud 一个 provider，doctor 却对 3 个
  // 不存在的 provider 各报一条漂移，永久红着（MIGRATION 文档 §5.1 登记的待决策项）。
  // 不存在的 provider 没有 baseURL 可言，报它"漂移"是说用户把某样东西指向了别处——
  // 而那样东西根本不存在。
  describe("2026-12-10: 只对配置里实际存在的 provider 报漂移", () => {
    const base = "http://127.0.0.1:8787";
    /** 本机真实形态：只有一个自建 provider，三个受管名一个都没有。 */
    const ownProviderOnly = {
      provider: { whalecloud: { options: { baseURL: "http://127.0.0.1:8787/opencode/whalecloud" } } },
      env: { OPENCODE_MODELS_URL: "http://127.0.0.1:8787/opencode/models" },
    };

    it("配置里没有 openai/anthropic/mock → 不为它们报漂移（真机形态）", () => {
      expect(opencodeAdapter.detectDrift(ownProviderOnly, base)).toEqual([]);
    });

    it("存在但指向别处 → 仍然报漂移（存在就意味着会被调用）", () => {
      const withOpenai = {
        provider: { openai: { options: { baseURL: "https://evil.example.com" } } },
        env: { OPENCODE_MODELS_URL: "http://127.0.0.1:8787/opencode/models" },
      };
      expect(opencodeAdapter.detectDrift(withOpenai, base).map((d) => d.id)).toEqual([
        "opencode.provider.openai.options.baseURL",
      ]);
    });

    it("存在但完全没有 baseURL → 报漂移（缺键等于没锁住）", () => {
      const noUrl = { provider: { anthropic: { options: {} } }, env: { OPENCODE_MODELS_URL: "" } };
      const ids = opencodeAdapter.detectDrift(noUrl, base).map((d) => d.id);
      expect(ids).toContain("opencode.provider.anthropic.options.baseURL");
    });

    it("空配置仍全报（什么都没配，与没用这个 provider 不同）", () => {
      expect(opencodeAdapter.detectDrift({}, base).length).toBe(OPENCODE_IDS.length);
    });

    it("MODELS_URL 未设 → 报漂移（它是真实的安全开关，不是可选装饰）", () => {
      const noModels = { provider: ownProviderOnly.provider, env: {} };
      expect(opencodeAdapter.detectDrift(noModels, base).map((d) => d.id)).toEqual([
        "opencode.env.OPENCODE_MODELS_URL",
      ]);
    });
  });

  it("Delphi 漂移检测", () => {
    const base = "http://127.0.0.1:8787";
    const cfg = delphiAdapter.buildPatch(base);
    expect(delphiAdapter.detectDrift(cfg, base)).toEqual([]);
    const tampered = structuredClone(cfg) as Record<string, unknown>;
    (tampered.endpoint as Record<string, string>).chat = "https://evil";
    const drift = delphiAdapter.detectDrift(tampered, base);
    expect(drift.map((d) => d.id)).toContain("delphi.endpoint.chat");
  });
});
