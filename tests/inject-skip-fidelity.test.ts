import { describe, expect, it } from "vitest";
import { inject } from "../src/canary/inject.ts";

// @test REQ-V2a-01
// @intent 不注入时必须**原样返回请求体**，一字节不动（2026-12-14）。
//
// `inject()` 有六条拒绝路径（不可解析 / 非对象 / 缺 messages / 无 user message /
// 注入点不是对象 / content 形态不可安置）。它们此前是六个连续的 `return skipped(body)`，
// 读起来要同时记住六个理由；重构把它们收成三个问题。
//
// 重构的风险正落在这里：只要有一条路径改成"返回重建后的体"，请求就被静默改写——
// 而调用方看不出差别（injected:false 一样会回落原逻辑），用户也看不出，
// 直到某次上游收到一个字段顺序变了、空白被压掉的请求。
// 所以断言的是**字符串恒等**，不是"行为大致相同"。

const CANARY = "llmveto-canary-0123456789ab";

describe("inject 的拒绝路径必须原样返回", () => {
  const cases: readonly { readonly why: string; readonly body: string }[] = [
    { why: "不可解析的 JSON", body: "not json {" },
    { why: "顶层是数组", body: '[{"role":"user","content":"hi"}]' },
    { why: "顶层是字符串", body: '"just a string"' },
    { why: "缺 messages", body: '{"model":"m","input":"hi"}' },
    { why: "messages 不是数组", body: '{"messages":"hi"}' },
    { why: "messages 为空", body: '{"messages":[]}' },
    { why: "content 形态不可安置", body: '{"messages":[{"role":"user","content":42}]}' },
  ];

  for (const c of cases) {
    it(`${c.why} → body 逐字符不变`, () => {
      const r = inject(c.body, CANARY);
      expect(r.injected).toBe(false);
      // 关键断言：不是"值相等"，是同一个字符串
      expect(r.body).toBe(c.body);
    });
  }

  // 刻意不含"只有 system message"这一形态：规格（v2a-requirements A-MIN2、
  // protocols/outcome.ts 注释）要求"整请求无 user message → 不注入"，而实现会注入到
  // 末条非 tool 的 message 上。二者不一致，属安全相关行为，已登记待决，不在此固化。

  it("可注入时确实改写，且 canary 出现在结果里", () => {
    const body = '{"messages":[{"role":"user","content":"hello"}]}';
    const r = inject(body, CANARY);
    expect(r.injected).toBe(true);
    expect(r.body).toContain(CANARY);
    expect(r.body).not.toBe(body);
  });
});
