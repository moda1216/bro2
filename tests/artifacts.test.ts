/** 产物账本投影测试：复刻 WorkBuddy 结果区的内核能力，改坏必红。 */
import assert from "node:assert/strict";
import test from "node:test";
import { mkdtempSync, writeFileSync, mkdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { EventType } from "../src/kernel/events.ts";
import type { Event, ToolCall, ToolResult } from "../src/kernel/events.ts";
import { projectArtifacts } from "../src/kernel/trajectory.ts";

function ev(seq: number, type: EventType, payload: Record<string, unknown>, turn = 1): Event {
  return { seq, ts: new Date().toISOString(), sessionId: "s-test", turn, step: 0, type, payload };
}

function written(root: string, files: Record<string, string>): { events: Event[]; root: string } {
  const events: Event[] = [];
  let seq = 0;
  for (const [path, content] of Object.entries(files)) {
    const id = `call-${path}`;
    const full = join(root, path);
    mkdirSync(join(full, ".."), { recursive: true });
    writeFileSync(full, content);
    const call: ToolCall = { id, name: "file_write", arguments: { path, content } };
    events.push(ev(++seq, EventType.ToolCall, { calls: [call] }));
    const result: ToolResult = { callId: id, name: "file_write", ok: true, output: "ok", elapsedMs: 1 };
    events.push(ev(++seq, EventType.ToolResult, { result }));
  }
  return { events, root };
}

test("产物投影：只列成功写入的文件，带真实内容预览与 MIME", () => {
  const root = mkdtempSync(join(tmpdir(), "art-"));
  const { events } = written(root, { "report.md": "# 标题\n正文", "data.csv": "a,b\n1,2" });
  const arts = projectArtifacts(events, root);
  assert.equal(arts.length, 2);
  const md = arts.find((a) => a.path === "report.md")!;
  assert.equal(md.name, "report.md");
  assert.equal(md.ext, ".md");
  assert.equal(md.mime, "text/markdown");
  assert.match(md.preview!, /标题/);
  assert.equal(md.missing, false);
  assert.ok(md.sizeBytes > 0);
});

test("产物投影：失败写入不是产物", () => {
  const root = mkdtempSync(join(tmpdir(), "art-"));
  const call: ToolCall = { id: "c1", name: "file_write", arguments: { path: "x.md", content: "x" } };
  const events = [
    ev(1, EventType.ToolCall, { calls: [call] }),
    ev(2, EventType.ToolResult, { result: { callId: "c1", name: "file_write", ok: false, error: "权限拒绝", elapsedMs: 1 } as ToolResult }),
  ];
  assert.equal(projectArtifacts(events, root).length, 0);
});

test("产物投影：磁盘被外部删除 → missing=true，不伪造内容", () => {
  const root = mkdtempSync(join(tmpdir(), "art-"));
  const call: ToolCall = { id: "c1", name: "file_write", arguments: { path: "gone.md", content: "x" } };
  const events = [
    ev(1, EventType.ToolCall, { calls: [call] }),
    ev(2, EventType.ToolResult, { result: { callId: "c1", name: "file_write", ok: true, elapsedMs: 1 } as ToolResult }),
  ];
  const arts = projectArtifacts(events, root);
  assert.equal(arts.length, 1);
  assert.equal(arts[0]!.missing, true);
  assert.equal(arts[0]!.preview, null);
});

test("改坏必红：apply_patch 写入也应被识别为产物", () => {
  const root = mkdtempSync(join(tmpdir(), "art-"));
  writeFileSync(join(root, "code.ts"), "const a = 1;");
  const call: ToolCall = { id: "c1", name: "apply_patch", arguments: { path: "code.ts" } };
  const events = [
    ev(1, EventType.ToolCall, { calls: [call] }),
    ev(2, EventType.ToolResult, { result: { callId: "c1", name: "apply_patch", ok: true, elapsedMs: 1 } as ToolResult }),
  ];
  const arts = projectArtifacts(events, root);
  assert.equal(arts.length, 1, "apply_patch 必须被识别，删除 WRITE_TOOLS 中的项会红");
});

test("产物投影：非写类工具（file_read）不进产物清单", () => {
  const root = mkdtempSync(join(tmpdir(), "art-"));
  const call: ToolCall = { id: "c1", name: "file_read", arguments: { path: "a.md" } };
  const events = [
    ev(1, EventType.ToolCall, { calls: [call] }),
    ev(2, EventType.ToolResult, { result: { callId: "c1", name: "file_read", ok: true, elapsedMs: 1 } as ToolResult }),
  ];
  assert.equal(projectArtifacts(events, root).length, 0);
});
