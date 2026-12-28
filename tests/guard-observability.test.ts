/**
 * bro2 · Guard 可观测性与外部策略实验入口契约（v2.51.4）
 *
 * 来源：Harness Leaderboard 7 题双臂对比的轨迹归因——16/21 次 bro2 停手是 guard，
 * 但 --quiet 下只打印 `[guard · N 步 · ...]` 而吞掉终止原因，无法区分 loop/tokens。
 * 本测试钉死：结构化 guardKind、quiet 明文原因、白名单策略入口、交付物核对接地。
 */
import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { createAgentOS } from "../src/index.ts";
import type { RuntimeConfig } from "../src/kernel/runtime.ts";
import { MockProvider } from "../src/models/mock.ts";
import { runCLI } from "../src/interfaces/cli.ts";
import { EventType } from "../src/kernel/events.ts";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");

function makeOS(
  t: { after: (fn: () => void | Promise<void>) => void },
  opts: { budget?: Record<string, number>; policy?: Record<string, string>; providerOverride?: MockProvider } = {},
) {
  const tmp = mkdtempSync(join(tmpdir(), "agentos-guardobs-"));
  const ws = join(tmp, "ws");
  const config = {
    storage: { dir: tmp },
    permission: { workspace: ws, allowedPaths: [ws] },
    ...(opts.budget ? { budget: opts.budget } : {}),
    ...(opts.policy ? { policy: opts.policy } : {}),
  } as unknown as Partial<RuntimeConfig>;
  const os = createAgentOS({ root: ROOT, evolvedState: false, plugins: [], autoApprove: true, config,
    ...(opts.providerOverride ? { providerOverride: opts.providerOverride } : {}) });
  t.after(async () => { await os.shutdown(); rmSync(tmp, { recursive: true, force: true }); });
  return { os, tmp, ws };
}

test("guard 熔断写结构化 guardKind + 明文 reason，RunEnd 事件可归因", async (t) => {
  const provider = new MockProvider({ script: [
    { content: "先读文件", toolCalls: [{ name: "file_read", arguments: { path: "a.txt" } }] },
    { content: "仍在工作", toolCalls: [] },
  ] });
  const { os } = makeOS(t, { budget: { maxTokens: 1 }, providerOverride: provider });
  const s = os.createSession("standard");
  const r = await os.run(s.id, "测试 token 熔断");
  assert.equal(r.stoppedBy, "guard");
  assert.equal(r.guardKind, "tokens");
  assert.match(r.reason, /超过 token 预算/);
  const end = s.trajectory.events().filter((e) => e.type === EventType.RunEnd).at(-1);
  assert.equal(end?.payload.guardKind, "tokens");
});

test("--quiet 仍保留 guard 终止原因行（不吞掉归因信息）", async (t) => {
  const provider = new MockProvider({ script: [
    { content: "先读文件", toolCalls: [{ name: "file_read", arguments: { path: "a.txt" } }] },
    { content: "仍在工作", toolCalls: [] },
  ] });
  const { os } = makeOS(t, { budget: { maxTokens: 1 }, providerOverride: provider });
  const origWrite = process.stdout.write.bind(process.stdout);
  const origExit = process.exitCode;
  let out = "";
  process.stdout.write = ((chunk: string | Uint8Array) => { out += String(chunk); return true; }) as typeof process.stdout.write;
  try {
    await runCLI(os, { task: "测试 quiet 原因输出", quiet: true });
  } finally {
    process.stdout.write = origWrite;
    process.exitCode = origExit;
  }
  assert.match(out, /\[guard · 超过 token 预算/);
  assert.match(out, /tokens\]/);
});

test("AGENTOS_POLICY 环境变量按白名单覆盖，非法值回退保守默认", async () => {
  const orig = process.env.AGENTOS_POLICY;
  const origRatio = process.env.AGENTOS_BUDGET_ADVISORY_RATIO;
  const tmp = mkdtempSync(join(tmpdir(), "agentos-policyenv-"));
  const cfg = { storage: { dir: tmp }, permission: { workspace: tmp, allowedPaths: [tmp] } } as unknown as Partial<RuntimeConfig>;
  try {
    process.env.AGENTOS_POLICY = JSON.stringify({ loopDetection: "advisory", compaction: "salience", grounding: "require-evidence" });
    process.env.AGENTOS_BUDGET_ADVISORY_RATIO = "0.8";
    const os = createAgentOS({ root: ROOT, evolvedState: false, plugins: [], config: cfg });
    assert.equal(os.policy.loopDetection, "advisory");
    assert.equal(os.policy.compaction, "salience");
    assert.equal(os.policy.grounding, "require-evidence");
    assert.equal(os.config.budget.budgetAdvisoryRatio, 0.8);
    await os.shutdown();
    process.env.AGENTOS_POLICY = JSON.stringify({ loopDetection: "bogus" });
    process.env.AGENTOS_BUDGET_ADVISORY_RATIO = "1.5";
    const os2 = createAgentOS({ root: ROOT, evolvedState: false, plugins: [], config: cfg });
    assert.equal(os2.policy.loopDetection, "exact");
    assert.equal(os2.config.budget.budgetAdvisoryRatio, undefined);
    await os2.shutdown();
  } finally {
    rmSync(tmp, { recursive: true, force: true });
    if (orig === undefined) delete process.env.AGENTOS_POLICY; else process.env.AGENTOS_POLICY = orig;
    if (origRatio === undefined) delete process.env.AGENTOS_BUDGET_ADVISORY_RATIO; else process.env.AGENTOS_BUDGET_ADVISORY_RATIO = origRatio;
  }
});

test("verify-delivery 对「有成功工具却直接宣告完成」打回一次核对，require-evidence 保持原语义", async (t) => {
  const provider = new MockProvider({ script: [
    { content: "写入", toolCalls: [{ name: "file_write", arguments: { path: "out.txt", content: "ok" } }] },
    { content: "Done. Written out.txt", toolCalls: [] },
    { content: "核对", toolCalls: [{ name: "file_read", arguments: { path: "out.txt" } }] },
    { content: "已核对并完成任务", toolCalls: [] },
  ] });
  const { os } = makeOS(t, { policy: { grounding: "verify-delivery" }, providerOverride: provider });
  const s = os.createSession("standard");
  const r = await os.run(s.id, "写入 out.txt 并核对");
  assert.equal(r.stoppedBy, "completed");
  const rejects = s.trajectory.events().filter((e) => e.type === EventType.GroundingReject);
  assert.equal(rejects.length, 1);
  assert.match(String(rejects[0].payload.reason), /核对交付物/);

  // 既有 require-evidence 尺子不变：不额外打回，RSI 晋升语义不受影响
  const p2 = new MockProvider({ script: [
    { content: "写入", toolCalls: [{ name: "file_write", arguments: { path: "out.txt", content: "ok" } }] },
    { content: "Done. Written out.txt", toolCalls: [] },
  ] });
  const { os: os2 } = makeOS(t, { policy: { grounding: "require-evidence" }, providerOverride: p2 });
  const s2 = os2.createSession("standard");
  assert.equal((await os2.run(s2.id, "写入 out.txt")).stoppedBy, "completed");
  assert.equal(s2.trajectory.events().filter((e) => e.type === EventType.GroundingReject).length, 0);
});
