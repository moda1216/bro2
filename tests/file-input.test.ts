import { test } from "node:test";
import assert from "node:assert/strict";
import { extractFileText, MAX_FILE_BYTES, MAX_FILE_CHARS } from "../src/kernel/events.ts";
import { createAgentOS } from "../src/index.ts";
import { MockProvider } from "../src/models/mock.ts";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { RuntimeConfig } from "../src/kernel/runtime.ts";

test("file-input: 无文件返回空，不污染 prompt", () => {
  const r = extractFileText(undefined);
  assert.deepEqual(r, { text: "", warnings: [] });
});

test("file-input: 内联 text 抽取为带文件名的文本块", () => {
  const r = extractFileText([{ name: "notes.csv", mimeType: "text/csv", text: "a,b\n1,2" }]);
  assert.match(r.text, /--- 文件: notes\.csv/);
  assert.match(r.text, /a,b\n1,2/);
  assert.match(r.text, /--- 文件结束: notes\.csv ---/);
  assert.equal(r.warnings.length, 0);
});

test("file-input: data URL（base64）解码为 UTF-8 文本", () => {
  const b64 = Buffer.from("你好 world", "utf8").toString("base64");
  const r = extractFileText([{ name: "greet.md", mimeType: "text/markdown", url: `data:text/markdown;base64,${b64}` }]);
  assert.match(r.text, /你好 world/);
});

test("file-input: 非文本类型（PDF/二进制）明确拒绝，不伪造内容", () => {
  const b64 = Buffer.from("fake pdf bytes").toString("base64");
  const r = extractFileText([{ name: "doc.pdf", mimeType: "application/pdf", url: `data:application/pdf;base64,${b64}` }]);
  assert.equal(r.text, "");
  assert.ok(r.warnings.some((w) => w.includes("非文本类型")));
});

test("file-input: 超 2MB 文件跳过并告警", () => {
  const big = "x".repeat(MAX_FILE_BYTES + 1);
  const r = extractFileText([{ name: "big.txt", mimeType: "text/plain", text: big }]);
  assert.equal(r.text, "");
  assert.ok(r.warnings.some((w) => w.includes("超过 2MB")));
});

test("file-input: 超总字符预算截断并告警", () => {
  const huge = "y".repeat(MAX_FILE_CHARS + 500);
  const r = extractFileText([{ name: "huge.txt", mimeType: "text/plain", text: huge }]);
  assert.ok(r.text.length <= MAX_FILE_CHARS + 100);
  assert.ok(r.warnings.some((w) => w.includes("截断")));
});

test("file-input: 数量超过 4 抛错", () => {
  assert.throws(() => extractFileText([1, 2, 3, 4, 5].map((i) => ({ name: `f${i}.txt`, text: "x" }))), /超过上限 4/);
});

test("file-input: HTTP /api/chat 接收 files 并经 SSE 完成；非文本文件告警不阻断", async () => {
  const root = mkdtempSync(join(tmpdir(), "fileinput-http-"));
  const provider = new MockProvider({ script: [{ content: "已读取文件。", toolCalls: [] }] });
  const os = createAgentOS({
    root, providerOverride: provider, autoApprove: true, plugins: [],
    config: {
      ...JSON.parse((await import("node:fs")).readFileSync(join(process.cwd(), "agentos.config.json"), "utf8")),
      storage: { dir: root },
      permission: { workspace: join(root, "ws"), allowedPaths: [join(root, "ws")] },
    } as unknown as Partial<RuntimeConfig>,
  });
  const { startServer } = await import("../src/interfaces/api.ts");
  const server = await startServer(os, { host: "127.0.0.1", port: 0, dataDir: join(root, "data") });
  const addr = server.address();
  const port = typeof addr === "object" && addr ? addr.port : 0;
  const base = `http://127.0.0.1:${port}`;

  const res = await fetch(`${base}/api/chat`, {
    method: "POST", headers: { "content-type": "application/json" },
    body: JSON.stringify({ text: "总结这个文件", files: [{ name: "data.csv", mimeType: "text/csv", text: "name,score\nalice,99" }] }),
  });
  assert.equal(res.status, 200);
  const raw = await res.text();
  assert.match(raw, /已读取文件/, "SSE 收到模型回答");

  const pdfWarn = await fetch(`${base}/api/chat`, {
    method: "POST", headers: { "content-type": "application/json" },
    body: JSON.stringify({ text: "读这个", files: [{ name: "doc.pdf", mimeType: "application/pdf", url: "data:application/pdf;base64,ZmFrZSBwZGY=" }] }),
  });
  assert.equal(pdfWarn.status, 200, "非文本文件不阻断请求");
  const warnText = await pdfWarn.text();
  assert.match(warnText, /非文本类型/, "跳过原因通过 SSE warning 可见，不静默");
  server.close();
  await os.shutdown();
});
