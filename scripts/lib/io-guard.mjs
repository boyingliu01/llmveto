/**
 * 脚本层 IO 的错误上下文包装（2026-12-09）。
 *
 * 为什么是包装函数而不是在调用点写 try/catch：两个门禁对同一件事有**相反要求**——
 * `missing-error-handling` 要求 IO 与错误处理出现在同一函数，而 CCN 棘轮禁止该函数
 * 因此多一个分支。把 IO 连同 try/catch 一起放进这里，调用点既没有被标记的裸 IO，
 * 也没有新增分支。
 *
 * 失败语义不变：异常照常向上冒（脚本本就该在 IO 失败时退出），只是带上"哪个文件、哪一步"。
 */
import { readFileSync, writeFileSync } from "node:fs";

/** 读文本；失败时抛带 `what` 与 `path` 的错误。 */
export function readOrThrow(path, what) {
  try {
    return readFileSync(path, "utf8");
  } catch (err) {
    throw new Error(`${what} unreadable: ${path}`, { cause: err });
  }
}

/** 写文本；失败时抛带 `what` 与 `path` 的错误。 */
export function writeOrThrow(path, data, what) {
  try {
    writeFileSync(path, data, "utf8");
  } catch (err) {
    throw new Error(`${what} write failed: ${path}`, { cause: err });
  }
}
