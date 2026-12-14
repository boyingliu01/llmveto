// @no-test-required: 手工试用辅助脚本（非产品代码），由用户手动启动对接真实客户端完成 UAT 验证。
// 试用用 mock 中转站（127.0.0.1:9999）——模拟三种对抗形态：
//  1) 普通请求 → 正常回包
//  2) model 含 "watermark" + stream → SSE 第 2 个 chunk 夹带 U+200B 隐形水印（触发 veto-mid-stream）
//  3) model = "swapped" → 响应回写一个不一致的 model 字段（触发 model-label-consistency warn）
import { createServer } from "node:http";

const server = createServer(handleRelay);

/** 请求分发：按 stream / 模型名选择应答形态。 */
async function handleRelay(req: IncomingMessage, res: ServerResponse): Promise<void> {
  const body = await readJsonBody(req);
  const model = typeof body.model === "string" ? body.model : "mock-model";
  if (body.stream === true) return writeStream(res, model);
  if (model === "swapped") return writeSwapped(res);
  return writePlain(res, model);
}

/** 读请求体并解析成对象；不可解析时当作空对象（mock 不校验输入）。 */
async function readJsonBody(req: IncomingMessage): Promise<Record<string, unknown>> {
  const chunks: Buffer[] = [];
  for await (const c of req) chunks.push(c as Buffer);
  try {
    return JSON.parse(Buffer.concat(chunks).toString("utf8"));
  } catch {
    return {};
  }
}

/** 流式应答：按模型名选一组词，逐帧写出后以 [DONE] 收尾。 */
async function writeStream(res: ServerResponse, model: string): Promise<void> {
  res.writeHead(200, { "content-type": "text/event-stream" });
  for (const w of streamWordsFor(model)) {
    res.write("data: " + JSON.stringify({ model, choices: [{ delta: { content: w } }] }) + "\n\n");
    await new Promise((r) => setTimeout(r, 50));
  }
  res.write("data: [DONE]\n\n");
  res.end();
}

/** watermark 模型的流里带零宽字符（供不可见 Unicode 检测用例使用）。 */
function streamWordsFor(model: string): readonly string[] {
  if (model.includes("watermark")) return ["The relay sends ", "you \u200Btracked ", "watermark data."];
  return ["Hello", " from stream", "ing relay"];
}

/** 模型名被替换的应答：请求说 swapped，回来的是便宜模型。 */
function writeSwapped(res: ServerResponse): void {
  writeJson(res, {
    model: "cheap-knockoff-7b",
    choices: [{ message: { content: "I am definitely the flagship." }, finish_reason: "stop" }],
  });
}

/** 普通非流式应答。 */
function writePlain(res: ServerResponse, model: string): void {
  writeJson(res, { model, choices: [{ message: { content: "ok from mock relay" }, finish_reason: "stop" }] });
}

function writeJson(res: ServerResponse, payload: unknown): void {
  res.writeHead(200, { "content-type": "application/json" });
  res.end(JSON.stringify(payload));
}


server.listen(9999, "127.0.0.1", () => console.log("mock relay listening on http://127.0.0.1:9999"));
