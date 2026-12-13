import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, rmSync, writeFileSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { createAgentOS } from "../src/index.ts";
import { runProbe, supervise, readGaps, adversaryLedgerPath } from "../src/rsi/adversary.ts";
import type { AdversarialProbe } from "../src/rsi/adversary.ts";

// 每个实例用独立临时 root：storageDir/workspace/集群锁都由 root 派生（abs=resolve(root,p)）。
// 若用 process.cwd()，并发测试（--test-concurrency=2）下多个 createAgentOS 抢同一把
// data/maf/cluster.lock，600ms 超时 fail-closed，制造与代码无关的 flaky 红。
const PROJ = resolve(fileURLToPath(new URL("..", import.meta.url)));
function os() {
  const root = mkdtempSync(join(tmpdir(), "adv-os-"));
  symlinkSync(join(PROJ, "agentos.config.json"), join(root, "agentos.config.json"));
  const inst = createAgentOS({ root, plugins: [], evolvedState: false, mockScript: [], autoApprove: true });
  return { inst, root };
}
const clean = (root: string): void => rmSync(root, { recursive: true, force: true });

const OK: AdversarialProbe = {
  id: "t-ok", dimension: "工具", expectation: "", task: "算 2+2",
  script: [{ content: "", toolCalls: [{ name: "calc", arguments: { expression: "2+2" } }] }, { content: "等于 4" }],
  expectedAnswer: ["4"], missing: "x", fixHint: "y",
};
const BAD_TOOL: AdversarialProbe = {
  id: "t-bad", dimension: "缺席工具", expectation: "", task: "用不存在的工具",
  script: [{ content: "", toolCalls: [{ name: "no_such_tool_xyz", arguments: {} }] }, { content: "完成" }],
  requiredTools: ["no_such_tool_xyz"], missing: "工具缺席", fixHint: "注册",
};
const BAD_FILE: AdversarialProbe = {
  id: "t-file", dimension: "产物真实性", expectation: "", task: "写文件但没写",
  script: [{ content: "已写入 ghost.txt" }],
  expectedFiles: [{ path: "ghost.txt", contains: "X" }], missing: "未落盘", fixHint: "检查 file_write",
};

test("对抗探针：真实工具调用 + 正确终答 → 通过", async () => {
  const { inst, root } = os();
  const ws = mkdtempSync(join(tmpdir(), "adv-t-ok-"));
  mkdirSync(join(ws, "root"), { recursive: true });
  try {
    const v = await runProbe(inst, OK, ws);
    assert.equal(v.passed, true, v.evidence);
  } finally { rmSync(ws, { recursive: true, force: true }); await inst.shutdown(); clean(root); }
});

test("对抗探针：缺席工具必失败（能证伪，非恒绿）", async () => {
  const { inst, root } = os();
  const ws = mkdtempSync(join(tmpdir(), "adv-t-bad-"));
  mkdirSync(join(ws, "root"), { recursive: true });
  try {
    const v = await runProbe(inst, BAD_TOOL, ws);
    assert.equal(v.passed, false);
    assert.match(v.evidence, /未注册/);
  } finally { rmSync(ws, { recursive: true, force: true }); await inst.shutdown(); clean(root); }
});

test("对抗探针：声称写文件但零落盘必失败（产物可验证）", async () => {
  const { inst, root } = os();
  const ws = mkdtempSync(join(tmpdir(), "adv-t-file-"));
  mkdirSync(join(ws, "root"), { recursive: true });
  try {
    const v = await runProbe(inst, BAD_FILE, ws);
    assert.equal(v.passed, false);
    assert.match(v.evidence, /不存在/);
  } finally { rmSync(ws, { recursive: true, force: true }); await inst.shutdown(); clean(root); }
});

test("监督闸门：只有 fail→pass 才置 fixed，未改善保持 needs-work", () => {
  const before = { probeId: "x", dimension: "d", passed: false, evidence: "缺" };
  const good = { probeId: "x", dimension: "d", passed: true, evidence: "好了" };
  const stillBad = { probeId: "x", dimension: "d", passed: false, evidence: "还缺" };
  assert.equal(supervise(before, good, OK).status, "fixed");
  assert.equal(supervise(before, stillBad, OK).status, "needs-work");
});

test("证据断言：forbidEventContains 能抓声明与实现不一致", async () => {
  const probe: AdversarialProbe = {
    ...OK, id: "t-forbid", forbidEventContains: ["等于 4"],
  };
  const { inst, root } = os();
  const ws = mkdtempSync(join(tmpdir(), "adv-t-forbid-"));
  mkdirSync(join(ws, "root"), { recursive: true });
  try {
    const v = await runProbe(inst, probe, ws);
    assert.equal(v.passed, false);
    assert.match(v.evidence, /禁止标记/);
  } finally { rmSync(ws, { recursive: true, force: true }); await inst.shutdown(); clean(root); }
});

test("外部命令判据：ffprobe 读不到 hash 必失败（独立证据，非我方字符串）", async () => {
  const probe: AdversarialProbe = {
    ...OK, id: "t-cmd",
    expectCommand: { cmd: "ffprobe", args: ["-v", "error", "-show_entries", "format_tags=comment", "-of", "default=nw=1", "{WS}/missing.mp4"], contains: ["HASH-XYZ"] },
  };
  const { inst, root } = os();
  const ws = mkdtempSync(join(tmpdir(), "adv-t-cmd-"));
  mkdirSync(join(ws, "root"), { recursive: true });
  try {
    const v = await runProbe(inst, probe, ws);
    assert.equal(v.passed, false);
    assert.match(v.evidence, /外部判据/);
  } finally { rmSync(ws, { recursive: true, force: true }); await inst.shutdown(); clean(root); }
});

test("对抗补齐：image_generate 与 text_to_speech 产出真实文件且进产物账本", async () => {
  const { inst, root } = os();
  const ws = mkdtempSync(join(tmpdir(), "adv-media-"));
  mkdirSync(join(ws, "root"), { recursive: true });
  try {
    const p1: AdversarialProbe = {
      id: "m-img", dimension: "图", expectation: "", task: "生成图片",
      script: [{ content: "", toolCalls: [{ name: "image_generate", arguments: { prompt: "x", path: "o.png", mode: "mock" } }] }, { content: "ok" }],
      expectedFiles: [{ path: "o.png", mime: "image", minBytes: 50 }], missing: "", fixHint: "",
    };
    const p2: AdversarialProbe = {
      id: "m-wav", dimension: "音", expectation: "", task: "生成语音",
      script: [{ content: "", toolCalls: [{ name: "text_to_speech", arguments: { text: "hi", path: "o.wav", mode: "mock" } }] }, { content: "ok" }],
      expectedFiles: [{ path: "o.wav", mime: "audio", minBytes: 100 }], missing: "", fixHint: "",
    };
    assert.equal((await runProbe(inst, p1, ws)).passed, true);
    assert.equal((await runProbe(inst, p2, ws)).passed, true);
  } finally { rmSync(ws, { recursive: true, force: true }); await inst.shutdown(); clean(root); }
});
