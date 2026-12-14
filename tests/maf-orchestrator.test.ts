import test from "node:test";
import assert from "node:assert/strict";
import { appendFileSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Orchestrator } from "../src/maf/orchestrator.ts";

test("持久 DAG 依赖、并发上限、幂等重放与审计", async () => {
  const root = mkdtempSync(join(tmpdir(), "maf-dag-")); let active = 0, peak = 0; const calls: string[] = [];
  const o = new Orchestrator(root, async (n) => { calls.push(n.id); active += 1; peak = Math.max(peak, active); await new Promise((r) => setTimeout(r, 5)); active -= 1; return `ok:${n.task}`; });
  const t = o.submit({ name: "测试DAG", nodes: [{ id: "a", task: "A" }, { id: "b", task: "B" }, { id: "c", task: "C", deps: ["a", "b"] }] });
  const done = await o.run(t.id); assert.equal(done.status, "succeeded"); assert.equal(peak <= 2, true); assert.equal(calls.at(-1), "c");
  await o.run(t.id); assert.equal(calls.length, 3); assert.equal(o.audit().filter((a) => a.action === "node.commit").length, 3);
});

test("进程崩溃后过期租约恢复，已提交副作用不重复", async () => {
  const root = mkdtempSync(join(tmpdir(), "maf-recover-")); let executions = 0;
  const executor = async (n: { id: string }): Promise<string> => { executions += 1; return `done:${n.id}`; };
  const one = new Orchestrator(root, executor, 500), t = one.submit({ name: "故障恢复", nodes: [{ id: "a", task: "A" }, { id: "b", task: "B", deps: ["a"] }] });
  const ledger = join(root, "maf", "cluster.jsonl");
  const recs = readFileSync(ledger, "utf8").trim().split("\n").map((l) => JSON.parse(l) as { seq: number; op: string; ts: string; by: string });
  const submitSeq = recs.find((r) => r.op === "task.submit")!.seq;
  const at = (deltaMs: number): string => new Date(Date.now() + deltaMs).toISOString();
  const mk = (op: string, nodeId: string, token: string, extra: Record<string, unknown> = {}): string => JSON.stringify({ seq: 0, ts: at(op === "claim" && nodeId === "b" ? -5000 : 0), by: "dead-worker", op, taskId: t.id, nodeId, token, ...extra });
  appendFileSync(ledger, [
    mk("claim", "a", "ta", { baseSeq: submitSeq, leaseUntil: at(60000) }),
    mk("commit", "a", "ta", { result: "done:a" }),
    mk("claim", "b", "tb", { baseSeq: submitSeq, leaseUntil: at(-4000) }),
  ].map((s, i) => { const r = JSON.parse(s) as Record<string, unknown>; r.seq = recs.length + i; return JSON.stringify(r); }).join("\n") + "\n");
  const two = new Orchestrator(root, executor, 500), recovered = two.get(t.id)!;
  assert.equal(recovered.nodes[1].status, "pending"); assert.ok(two.audit().some((a) => a.action === "lease.recover"));
  const done = await two.run(t.id); assert.equal(done.status, "succeeded"); assert.equal(executions, 1); assert.equal(done.nodes[0].result, "done:a");
});

test("定时器自动领取到期 DAG，停止后不再触发", async () => {
  const root = mkdtempSync(join(tmpdir(), "maf-timer-")); let n = 0;
  const o = new Orchestrator(root, async () => { n += 1; return "ok"; });
  o.submit({ name: "周期任务", trigger: "interval", intervalMs: 1, nodes: [{ id: "a", task: "A" }] });
  o.start(10);
  for (let i = 0; i < 100 && n === 0; i++) await new Promise((r) => setTimeout(r, 50));
  o.stop();
  await new Promise((r) => setTimeout(r, 200));
  const after = n; await new Promise((r) => setTimeout(r, 150));
  assert.equal(after >= 1, true); assert.equal(n, after);
});
test("取消会传播 AbortSignal，循环依赖和未知依赖 fail-closed", async () => {
  const root = mkdtempSync(join(tmpdir(), "maf-cancel-"));
  const o = new Orchestrator(root, async (_n, ctx) => new Promise<string>((resolve, reject) => { ctx.signal.addEventListener("abort", () => reject(new Error("aborted"))); setTimeout(() => resolve("late"), 100); }));
  const t = o.submit({ name: "取消", nodes: [{ id: "a", task: "A", maxAttempts: 1 }] });
  const running = o.run(t.id); o.cancel(t.id); const done = await running;
  assert.equal(done.status, "cancelled"); assert.equal(done.nodes[0].status, "cancelled");
  assert.throws(() => o.submit({ name: "环", nodes: [{ id: "a", task: "A", deps: ["b"] }, { id: "b", task: "B", deps: ["a"] }] }), /循环/);
  assert.throws(() => o.submit({ name: "未知", nodes: [{ id: "a", task: "A", deps: ["x"] }] }), /未知依赖/);
});

test("改坏必红：心跳遇锁竞争不得崩宿主进程（v2.47.0 修复 live eval 崩溃）", async () => {
  const { mkdirSync, writeFileSync } = await import("node:fs");
  const root = mkdtempSync(join(tmpdir(), "maf-hb-"));
  const o = new Orchestrator(root, async () => "ok");
  // 预置一把「新鲜」的锁（mtime 在 LOCK_STALE_MS 内），使 withLock 必然等待并超时
  const lockDir = join(root, "maf", "cluster.lock");
  mkdirSync(lockDir, { recursive: true });
  writeFileSync(join(lockDir, "owner"), "someone-else");

  let threw: Error | undefined;
  const onUncaught = (e: Error): void => { threw = e; };
  process.on("uncaughtException", onUncaught);
  try {
    o.start(100);                                  // 心跳周期 100ms
    await new Promise((r) => setTimeout(r, 900));  // 跨多个心跳周期，锁始终被占
    // 修复后：心跳静默跳过，进程存活；修复前：uncaughtException「锁等待超时」直接崩进程
    assert.equal(threw, undefined, `心跳崩了宿主进程：${threw?.message}`);

    // 释放锁后必须恢复正常 —— 证明心跳失败没有把 busy 永久卡死
    rmSync(lockDir, { recursive: true, force: true });
    const t = o.submit({ name: "恢复探针", nodes: [{ id: "a", task: "A" }] });
    assert.equal((await o.run(t.id)).status, "succeeded", "锁释放后 orchestrator 必须恢复正常执行");
  } finally {
    process.off("uncaughtException", onUncaught);
    o.stop();
    rmSync(root, { recursive: true, force: true });
  }
});
