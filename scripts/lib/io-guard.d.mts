/** `io-guard.mjs` 的类型声明（TS 脚本以 ESM 方式导入时需要）。 */

/** 读文本；失败时抛带 `what` 与 `path` 的错误。 */
export function readOrThrow(path: string, what: string): string;

/** 写文本；失败时抛带 `what` 与 `path` 的错误。 */
export function writeOrThrow(path: string, data: string, what: string): void;
