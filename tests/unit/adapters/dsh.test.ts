import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { directProvidersOf, dshAdapter, isLoopbackUpstream, managedProvidersOf, providerIdsOf, routeFor } from "../../../src/adapters/dsh.ts";
import { writeBaseUrl } from "../../../src/adapters/dsh-io.ts";

// @test REQ-VETO-009
// @intent DSH 适配器：`cordis.patch.yml` 的 `providers.<id>.baseURL`。
//
// 为什么这个适配器存在（2026-12-08 实测）：DSH 是最常用的客户端，却在受管客户端枚举之外，
// doctor 对它一无所知。实际后果是 profile 里 `whalecloud` 走网关、`ailb` 直连中转站，
// 一个受保护一个不受保护，**没有任何工具会告诉你**。
//
// 本文件锁定三件容易做错的事：
//   ① 只认 `providers:` 块，不误碰同文件里的 `provider:`（单数，当前选中的 provider id）；
//   ② 回环代理（dsh-model bridge 127.0.0.1:8317）不算漂移，否则 5 条噪音会淹没真问题；
//   ③ 定位不确定时拒绝写入，而不是猜。

const dir = mkdtempSync(join(tmpdir(), "llmveto-dsh-"));
let n = 0;
function freshFile(content: string | null): string {
  n += 1;
  const p = join(dir, `cordis-${n}.yml`);
  if (content !== null) writeFileSync(p, content, "utf8");
  return p;
}

/** 与真实 profile 同形的片段：4 空格 `providers:`，6 空格 provider，8 空格键。 */
const PROFILE = `plugins:
  - id: agent-default-model
    config:
      provider: ailb
      model: g-deepseek-flash
  - id: model-providers
    config:
      providers:
        dsh-model-auto:
          displayName: Auto
          baseURL: http://127.0.0.1:8317/v1
        whalecloud:
          displayName: 浩鲸科技
          baseURL: http://127.0.0.1:8787/dsh/cliproxy
        ailb:
          displayName: 大创实验室
          # 这里的注释必须原样保留
          baseURL: https://lab.iwhalecloud.com/gpt-proxy
          models:
            - id: g-deepseek-flash
`;

const GW = "http://127.0.0.1:8787";

describe("DSH 适配器：providers 定位", () => {
  it("只读 providers: 块里的 provider，不把 provider:（单数）当成定义表", () => {
    expect(providerIdsOf(PROFILE)).toEqual(["dsh-model-auto", "whalecloud", "ailb"]);
  });

  it("routeFor 拼出网关路由", () => {
    expect(routeFor(GW, "ailb")).toBe("http://127.0.0.1:8787/dsh/ailb");
    expect(routeFor("http://127.0.0.1:8787/", "whalecloud")).toBe("http://127.0.0.1:8787/dsh/whalecloud");
  });

  it("readCurrentConfig 读出各 provider 的 baseURL", () => {
    const p = freshFile(PROFILE);
    const current = dshAdapter.readCurrentConfig({ LLMVETO_DSH_PROFILE: p } as never);
    const providers = current.providers as Record<string, { baseURL: string }>;
    expect(providers.whalecloud!.baseURL).toBe("http://127.0.0.1:8787/dsh/cliproxy");
    expect(providers.ailb!.baseURL).toBe("https://lab.iwhalecloud.com/gpt-proxy");
  });
});

describe("DSH 适配器：漂移判定只报真正不受保护的 provider", () => {
  const driftIds = (raw: string): string[] => {
    const p = freshFile(raw);
    const current = dshAdapter.readCurrentConfig({ LLMVETO_DSH_PROFILE: p } as never);
    return dshAdapter.detectDrift(current, GW).map((d) => d.id);
  };

  it("已接入网关的 provider 不算漂移", () => {
    expect(driftIds(PROFILE)).not.toContain("dsh.provider.whalecloud.baseURL");
  });

  it("直连外部上游的 provider 算漂移（ailb）", () => {
    expect(driftIds(PROFILE)).toEqual(["dsh.provider.ailb.baseURL"]);
  });

  it("**回环代理不算漂移**：dsh-model bridge 的 8317 是本地代理，不是绕过保护", () => {
    // 这条是修正后的判据。若按"不等于网关就算漂移"，本机 profile 会产出 5 条噪音，
    // 把唯一需要用户决定的 ailb 淹掉，doctor 就失去可操作性。
    expect(driftIds(PROFILE)).not.toContain("dsh.provider.dsh-model-auto.baseURL");
  });

  it("isLoopbackUpstream 覆盖 127.0.0.1 / localhost / [::1]，且解析失败不算回环", () => {
    expect(isLoopbackUpstream("http://127.0.0.1:8317/v1")).toBe(true);
    expect(isLoopbackUpstream("http://localhost:8787/dsh/x")).toBe(true);
    expect(isLoopbackUpstream("http://[::1]:8787/dsh/x")).toBe(true);
    expect(isLoopbackUpstream("https://lab.iwhalecloud.com/gpt-proxy")).toBe(false);
    expect(isLoopbackUpstream("not a url")).toBe(false);
  });
});

describe("DSH 适配器：用户声明的刻意直连不算漂移", () => {
  const driftIds = (raw: string, extra: Record<string, string> = {}): string[] => {
    const p = freshFile(raw);
    const current = dshAdapter.readCurrentConfig({ LLMVETO_DSH_PROFILE: p, ...extra } as never);
    return dshAdapter.detectDrift(current, GW).map((d) => d.id);
  };

  it("未声明时，直连外部上游的 provider 报漂移（默认行为不变）", () => {
    expect(driftIds(PROFILE)).toEqual(["dsh.provider.ailb.baseURL"]);
  });

  it("声明为刻意直连 → 不再报漂移", () => {
    // 刻意直连是用户的合法选择（网关故障时留活路）。永久红灯会让红灯失去意义。
    expect(driftIds(PROFILE, { LLMVETO_DSH_DIRECT_PROVIDERS: "ailb" })).toEqual([]);
  });

  it("声明别的 provider 不影响这个", () => {
    expect(driftIds(PROFILE, { LLMVETO_DSH_DIRECT_PROVIDERS: "dsh-model-auto" })).toEqual([
      "dsh.provider.ailb.baseURL",
    ]);
  });

  it("声明不改变路由事实：provider 仍然直连，只是不再算故障", () => {
    const p = freshFile(PROFILE);
    const current = dshAdapter.readCurrentConfig({
      LLMVETO_DSH_PROFILE: p,
      LLMVETO_DSH_DIRECT_PROVIDERS: "ailb",
    } as never);
    const providers = current.providers as Record<string, { baseURL: string }>;
    expect(providers.ailb!.baseURL).toBe("https://lab.iwhalecloud.com/gpt-proxy");
  });

  it("directProvidersOf：逗号分隔、允许空白、未设为空", () => {
    expect(directProvidersOf({} as never)).toEqual([]);
    expect(directProvidersOf({ LLMVETO_DSH_DIRECT_PROVIDERS: " a , b " } as never)).toEqual(["a", "b"]);
  });
});

describe("DSH 适配器：写入保留注释与排版", () => {
  it("改 baseURL 只动那一行，注释与其它 provider 不动", () => {
    const p = freshFile(PROFILE);
    const changed = writeBaseUrl(p, "providers", "ailb", "http://127.0.0.1:8787/dsh/ailb");
    expect(changed).toBe(true);
    const after = readFileSync(p, "utf8");
    expect(after).toContain("baseURL: http://127.0.0.1:8787/dsh/ailb");
    expect(after).toContain("# 这里的注释必须原样保留");
    expect(after).toContain("baseURL: http://127.0.0.1:8317/v1"); // dsh-model-auto 未被改
    expect(after).toContain("baseURL: http://127.0.0.1:8787/dsh/cliproxy"); // whalecloud 未被改
  });

  it("值已正确时不写盘（幂等，避免无谓的备份与 mtime 变化）", () => {
    const p = freshFile(PROFILE);
    expect(writeBaseUrl(p, "providers", "whalecloud", "http://127.0.0.1:8787/dsh/cliproxy")).toBe(false);
  });

  it("provider 不存在 → 拒绝写入（不凭空创建，否则会造成已接入的错觉）", () => {
    const p = freshFile(PROFILE);
    expect(() => writeBaseUrl(p, "providers", "不存在的provider", "http://x")).toThrow(/找不到 provider/u);
  });

  it("找不到 providers: 块 → 拒绝写入", () => {
    const p = freshFile("plugins: []\n");
    expect(() => writeBaseUrl(p, "providers", "ailb", "http://x")).toThrow(/找不到 providers/u);
  });

  it("同一 provider 内出现两个 baseURL → 拒绝写入（无法确定改哪个）", () => {
    const dup = PROFILE.replace(
      "          baseURL: https://lab.iwhalecloud.com/gpt-proxy",
      "          baseURL: https://a.example\n          baseURL: https://b.example",
    );
    const p = freshFile(dup);
    expect(() => writeBaseUrl(p, "providers", "ailb", "http://x")).toThrow(/2 个 baseURL/u);
  });

  it("provider 没有 baseURL 键 → 拒绝插入（无 baseURL 走客户端默认端点，语义不同）", () => {
    const noUrl = `providers:
  plain:
    displayName: Plain
`;
    const p = freshFile(noUrl);
    expect(() => writeBaseUrl(p, "providers", "plain", "http://x")).toThrow(/没有 baseURL/u);
  });
});

describe("DSH 适配器：写托管需要显式确认", () => {
  it("未设 LLMVETO_CONFIRM_MANAGED_WRITE 时 applyManagedConfig 拒绝", () => {
    const p = freshFile(PROFILE);
    expect(() => dshAdapter.applyManagedConfig({ LLMVETO_DSH_PROFILE: p } as never, GW)).toThrow();
  });
});

// @test REQ-VETO-009
// @intent 写盘只接管白名单内的 provider（2026-12-10）。
//
// 这是"反复回归"的根源修复：原实现遍历 profile 里所有 provider 并逐个改写，
// 于是用户刻意直连的 ailb 每次写盘都被接回网关，而用户手工改回去的下一次又被覆盖。
// 白名单把"接进网关"变成必须声明的动作，而不是一次写盘的副作用。
describe("DSH 适配器：写盘只接管用户声明的 provider", () => {
  const CONFIRMED = { LLMVETO_CONFIRM_MANAGED_WRITE: "1" } as const;
  // 用断言把"读回"收在一行：IO 与断言在同一处，避免额外分支。
  const apply = (raw: string, extra: Record<string, string> = {}): string => {
    const p = freshFile(raw);
    dshAdapter.applyManagedConfig({ LLMVETO_DSH_PROFILE: p, ...CONFIRMED, ...extra } as never, GW);
    return readFileSync(p, "utf8");
  };

  it("**未声明 = 一个都不写**：整个 profile 逐字节不变", () => {
    // 开源软件的立场：本软件不知道你的 provider 叫什么，也不会猜。
    // 写死任何一个默认 provider 名，对其他用户都是"接管了他没指定的东西"。
    expect(apply(PROFILE)).toBe(PROFILE);
  });

  it("未声明时返回值带说明，而不是静默只返回路径（否则用户以为工具坏了）", () => {
    const p = freshFile(PROFILE);
    const out = dshAdapter.applyManagedConfig(
      { LLMVETO_DSH_PROFILE: p, ...CONFIRMED } as never, GW,
    );
    expect(out).toContain(p);
    expect(out).toContain("LLMVETO_DSH_MANAGED_PROVIDERS");
    expect(out).toContain("nothing written");
  });

  it("声明一个 → 只改它，其余逐个字节不变", () => {
    const after = apply(PROFILE, { LLMVETO_DSH_MANAGED_PROVIDERS: "whalecloud" });
    expect(after).toContain("baseURL: http://127.0.0.1:8787/dsh/whalecloud");
    expect(after).toContain("baseURL: https://lab.iwhalecloud.com/gpt-proxy"); // ailb 原样
    expect(after).toContain("baseURL: http://127.0.0.1:8317/v1"); // dsh-model-auto 原样
  });

  it("声明的 provider 注释与相邻 provider 都不动", () => {
    const after = apply(PROFILE, { LLMVETO_DSH_MANAGED_PROVIDERS: "whalecloud" });
    expect(after).toContain("# 这里的注释必须原样保留");
  });

  it("任意名字都可声明——不依赖任何内置 provider 名", () => {
    // 这条钉住"没有写死的名字"：用 profile 里本不存在的自定义 provider 验证
    // 用户声明与实现之间没有隐含的名字约定。
    const custom = [
      "plugins:",
      "  - id: model-providers",
      "    config:",
      "      providers:",
      "        some-relay:",
      "          baseURL: https://relay.example.com/v1",
      "        another-one:",
      "          baseURL: https://other.example.com/v1",
      "",
    ].join("\n");
    const after = apply(custom, { LLMVETO_DSH_MANAGED_PROVIDERS: "some-relay" });
    expect(after).toContain("baseURL: http://127.0.0.1:8787/dsh/some-relay");
    expect(after).toContain("baseURL: https://other.example.com/v1"); // 未声明的保持原样
  });

  it("多个 provider 逗号分隔，允许空白", () => {
    const after = apply(PROFILE, { LLMVETO_DSH_MANAGED_PROVIDERS: " whalecloud , ailb " });
    expect(after).toContain("baseURL: http://127.0.0.1:8787/dsh/whalecloud");
    expect(after).toContain("baseURL: http://127.0.0.1:8787/dsh/ailb");
  });

  it("空串与未设同义：一个都不写", () => {
    expect(apply(PROFILE, { LLMVETO_DSH_MANAGED_PROVIDERS: "" })).toBe(PROFILE);
  });

  it("声明的 provider 在 profile 中不存在 → 跳过，不凭空创建", () => {
    const after = apply(PROFILE, { LLMVETO_DSH_MANAGED_PROVIDERS: "whalecloud,不存在的" });
    expect(after).not.toContain("不存在的");
    expect(after).toContain("baseURL: http://127.0.0.1:8787/dsh/whalecloud");
  });

  it("managedProvidersOf：未设 / 空串 / 全空白 都得到空集（没有任何默认 provider）", () => {
    expect(managedProvidersOf({} as never)).toEqual([]);
    expect(managedProvidersOf({ LLMVETO_DSH_MANAGED_PROVIDERS: "" } as never)).toEqual([]);
    expect(managedProvidersOf({ LLMVETO_DSH_MANAGED_PROVIDERS: "  " } as never)).toEqual([]);
    expect(managedProvidersOf({ LLMVETO_DSH_MANAGED_PROVIDERS: "a,,b" } as never)).toEqual(["a", "b"]);
  });
});

describe("DSH 适配器：默认路径解析", () => {
  it("DSH_HOME 优先于 ~/.dsh", () => {
    expect(dshAdapter.defaultConfigPath({ DSH_HOME: "/custom/dsh" } as never)).toBe(
      join("/custom/dsh", "profiles", "web", "cordis.patch.yml"),
    );
  });

  it("LLMVETO_DSH_PROFILE 直接覆盖整个路径", () => {
    expect(dshAdapter.defaultConfigPath({ LLMVETO_DSH_PROFILE: "/x/p.yml" } as never)).toBe("/x/p.yml");
  });
});
