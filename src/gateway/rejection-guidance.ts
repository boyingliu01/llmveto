// @no-test-required: 单元测试在 tests/unit/gateway/rejection-detail.test.ts
/**
 * REQ-ESC-004：502 的自包含消息与确定性处置建议。
 *
 * 旧文案（"matched text is not shown"）是死胡同：用户既不知道哪条规则命中，也不知道
 * 下一步能做什么。这里把"原因（规则/命中摘要/是否重试）"与"下一步"拼成一句可判断的
 * message，并给出按 type/checker/rule 确定性排序的 remediation 列表。
 */
import type { HitDigest } from "../shared/hit-digest.ts";
import type { DiagnosisType } from "./rejection-diagnostics.ts";

export interface GuidanceInput {
  readonly type: DiagnosisType;
  readonly reason: string | undefined;
  readonly ruleId?: string;
  readonly checker?: string;
  readonly offsets?: readonly number[];
  readonly hit?: HitDigest;
  readonly retrySameBody: boolean;
  readonly escapeAvailable: boolean;
}

export interface Guidance {
  readonly message: string;
  readonly remediation: readonly string[];
}

const MAX_MESSAGE_LENGTH = 1024;
const RETRY_PHRASE = "Retrying the identical request body will be blocked again.";
const ESCAPE_PHRASE = "To allow this exact rule once, run in a local terminal: llmveto allow-once.";
const ESCAPE_REMEDIATION = "To skip this single blocking rule once, run in a local terminal: llmveto allow-once.";

export function buildGuidance(p: GuidanceInput): Guidance {
  const remediation = remediationOf(p);
  return {
    message: truncate(`${prefixOf(p)} The request was not forwarded upstream.${p.retrySameBody ? ` ${RETRY_PHRASE}` : ""}${p.escapeAvailable ? ` ${ESCAPE_PHRASE}` : ""}`),
    remediation,
  };
}

function prefixOf(p: GuidanceInput): string {
  if (p.ruleId !== undefined && p.checker !== undefined) {
    const where = whereOf(p);
    if (p.type === "coverage_gap") {
      return `Blocked: secret-shaped content in a field the gateway does not inspect matched ${p.ruleId}${where}.`;
    }
    return `Blocked by ${p.checker}/${p.ruleId}${where}.`;
  }
  if (p.reason !== undefined) return `Blocked: ${p.reason}.`;
  return "Blocked by the gateway.";
}

/** 命中摘要的位置片段；prefix 为空串（len≤2）时改写为 hit length。 */
function whereOf(p: GuidanceInput): string {
  const offset = p.offsets?.[0];
  if (p.hit === undefined) return offset === undefined ? "" : ` (offset ${offset})`;
  if (p.hit.prefix === "") {
    return offset === undefined ? ` (hit length ${p.hit.len})` : ` (hit length ${p.hit.len} at offset ${offset})`;
  }
  return offset === undefined ? ` (hit ${p.hit.prefix})` : ` (hit ${p.hit.prefix} at offset ${offset})`;
}

function remediationOf(p: GuidanceInput): readonly string[] {
  const items = baseRemediation(p);
  return p.escapeAvailable ? [...items, ESCAPE_REMEDIATION] : items;
}

function baseRemediation(p: GuidanceInput): readonly string[] {
  if (p.type === "coverage_gap") {
    return ["Move the matched value out of the field the gateway does not inspect, or remove it before retrying."];
  }
  if (p.checker === "egress-secret-scan") {
    return ["Remove or replace the credential-shaped string (use an example value that is clearly not a real credential)."];
  }
  if (p.checker === "dangerous-command-scan") {
    return ["Review the command at the reported offset and rewrite it without reading credential files."];
  }
  if (p.checker === "invisible-unicode-scan") {
    return ["Remove the invisible Unicode characters at the reported offsets and retry."];
  }
  if (p.checker === "tool-call-shape") {
    return ["Fix the tool call to match the declared tool schema (tool name, required arguments, JSON arguments)."];
  }
  return ["Inspect this request's evidence record and fix the flagged content before retrying; llmveto doctor checks gateway configuration."];
}

function truncate(message: string): string {
  return message.length <= MAX_MESSAGE_LENGTH ? message : `${message.slice(0, MAX_MESSAGE_LENGTH - 1)}…`;
}
