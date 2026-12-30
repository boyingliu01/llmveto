/**
 * 运行时生成的假凭据（测试专用）。
 *
 * 不要把“格式合法、可被检测”的凭据字面量写进仓库：开发/讨论本项目的会话一旦读到
 * 静态夹具，历史上下文就会在后续每轮请求里触发阻断。所有需要真实形态探针的测试
 * 都在运行时调用这里生成，源码中不出现完整凭据串。
 *
 * 值由固定种子伪随机生成：既避开生产白名单的精确摘要，也不会因每次运行随机变化
 * 而让断言/快照抖动。前缀保留原夹具的可见前缀，兼容只检查前缀/长度的既有断言。
 */
const ALNUM = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789";
const UPPER_ALNUM = "ABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789";

function seedState(seed: string): number {
  let hash = 2166136261;
  for (let i = 0; i < seed.length; i++) hash = Math.imul(hash ^ seed.charCodeAt(i), 16777619);
  return hash >>> 0;
}

function randomChars(seed: string, count: number, alphabet: string = ALNUM): string {
  let state = seedState(seed) || 0x9e3779b9;
  let out = "";
  while (out.length < count) {
    state ^= state << 13;
    state ^= state >>> 17;
    state ^= state << 5;
    state >>>= 0;
    out += alphabet[state % alphabet.length];
  }
  return out.slice(0, count);
}

/** 运行时高熵 OpenAI `sk-` 凭据；默认长度/前缀与历史夹具一致（29 / sk-abcde）。 */
export function syntheticOpenAiKey(length = 29, seed = "openai"): string {
  const prefix = "sk-abcde";
  return prefix + randomChars(`${seed}:openai:${length}`, Math.max(0, length - prefix.length));
}

/** 运行时高熵 Anthropic `sk-ant-` 凭据；默认长度/前缀与历史夹具一致（36 / sk-ant-a）。 */
export function syntheticAnthropicKey(length = 36, seed = "anthropic"): string {
  const prefix = "sk-ant-a";
  return prefix + randomChars(`${seed}:anthropic:${length}`, Math.max(0, length - prefix.length));
}

/** 运行时高熵 GitHub `ghp_` 凭据；默认长度/前缀与历史夹具一致（40 / ghp_a1B2）。 */
export function syntheticGithubToken(length = 40, seed = "github"): string {
  const prefix = "ghp_a1B2";
  return prefix + randomChars(`${seed}:github:${length}`, Math.max(0, length - prefix.length));
}

/** 运行时高熵 AWS `AKIA` 凭据；默认长度/前缀与历史夹具一致（20 / AKIAQ7）。 */
export function syntheticAwsKey(length = 20, seed = "aws"): string {
  const prefix = "AKIAQ7";
  return prefix + randomChars(`${seed}:aws:${length}`, Math.max(0, length - prefix.length), UPPER_ALNUM);
}
