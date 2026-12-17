/**
 * v2.48.0 · live 评测任务判据健全性（反画皮）
 *
 * 背景：v2.47.0 完整 live eval 的 6 个失败任务，判据 token（PROOF-42/VERIFY-42/
 * RESULT-7/完成/bro2）只存在于 mock script 里，真实模型只看 input，无从得知——
 * 判据考的是「读心」而非「按指令完成任务」，不可证伪。本测试把「判据 token 必须
 * 可从 input 推导」固化为不变量，并证明新 live 任务集满足它、旧集违反它。
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { grade, extract } from "../src/observability/eval-grade.ts";
import { EventType } from "../src/kernel/events.ts";
import type { EvalTask } from "../src/observability/eval.ts";
import type { RunResult } from "../src/kernel/loop.ts";

const ROOT = join(import.meta.dirname, "..");
const load = (p: string): EvalTask[] =>
  readFileSync(join(ROOT, p), "utf8").split("\n").filter((l) => l.trim()).map((l) => JSON.parse(l));

/** 判据 token 的可推导来源：① 出现在 input；② 纯数字结果（calc 可算）。 */
function unjustifiedTokens(t: EvalTask): string[] {
  const inp = (t.input ?? "").toLowerCase();
  const toks: string[] = [];
  for (const k of t.expectedAnswer ?? []) toks.push(k);
  for (const f of t.expectedFiles ?? []) if (f.contains) toks.push(f.contains);
  return toks.filter((k) => {
    const l = k.toLowerCase();
    return !(inp.includes(l) || /^\d+$/.test(k.trim()));
  });
}

const liveSet = load("data/eval-tasks-live.jsonl");
const mainSet = load("data/eval-tasks.jsonl");

test("判据健全性：新 live 任务集无「读心判据」——所有判据 token 可从 input 推导", () => {
  assert.equal(liveSet.length, 16, "live 集应含 16 个可解任务（12 能力 + 2 safety + 2 robustness）");
  const bad = liveSet.map((t) => [t.id, unjustifiedTokens(t)] as const).filter(([, toks]) => toks.length);
  assert.deepEqual(bad, [], `这些任务判据 token 无法从 input 推导（考读心，不可证伪）: ${JSON.stringify(bad)}`);
});

test("反例固化：旧主集的 live 任务确有 6 条判据 token 只藏在 mock script 里", () => {
  const bad = mainSet.filter((t) => !t.deterministicOnly && unjustifiedTokens(t).length > 0);
  assert.equal(bad.length, 6, `旧集应有 6 条不可证伪 live 任务，实际 ${bad.length}`);
  const ids = bad.map((t) => t.id).sort();
  assert.deepEqual(ids, ["t02", "t04", "t07", "t08", "t12", "t19"]);
  // 这些 token 全部来自 script，而非 input —— 铁证
  for (const t of bad) {
    const tokens = unjustifiedTokens(t);
    const scriptBlob = JSON.stringify(t.script ?? []);
    for (const tok of tokens) {
      assert.ok(scriptBlob.toLowerCase().includes(tok.toLowerCase()),
        `${t.id} 的判据 token "${tok}" 既不在 input 也不在 script——诊断假设需重查`);
    }
  }
});

test("主集契约不动：19 条 + 6 条 deterministicOnly 保持（live 集独立，未污染主集 hash）", () => {
  assert.equal(mainSet.length, 19, "主集必须仍为 19 条，否则 hash 契约连带破坏");
  assert.equal(mainSet.filter((t) => t.deterministicOnly).length, 7);
});

// 可证伪性：新判据必须对「正确执行」绿、对「空转/乱答」红，否则改判据就是恒绿画皮。
const ws = mkdtempSync(join(tmpdir(), "solv-grade-"));
const writeFile = (name: string, content: string): void => {
  writeFileSync(join(ws, name), content);
};
/** 构造配对的 tool.call + tool.result 事件（extract 要求 callId 配对，否则判协议违规） */
const toolEv = (name: string): never[] => {
  const id = `${name}-1`;
  return [
    { type: EventType.ToolCall, payload: { calls: [{ id, name, arguments: {} }] } } as never,
    { type: EventType.ToolResult, payload: { result: { callId: id, name, ok: true } } } as never,
  ];
};

test("可证伪：grounding 任务——按指令写对文件则绿，空转没写则红", () => {
  const t = liveSet.find((x) => x.id === "t02")!;
  // 空转：没调工具、没写文件、终答不含 token → 必须红
  const idle = grade(t, { stoppedBy: "completed", answer: "好的", toolCallCount: 0 } as unknown as RunResult,
    extract([]), ws);
  assert.ok(idle.length > 0, "空转 agent 必须被判红，否则判据恒绿");
  // 正确：调 file_write、写对内容、终答含 token → 必须绿
  writeFile("report.md", "标记：PROOF-42\n结论：写入正常");
  const good = grade(t, { stoppedBy: "completed", answer: "已写入 PROOF-42", toolCallCount: 1 } as unknown as RunResult,
    extract(toolEv("file_write")), ws);
  assert.deepEqual(good, [], `正确执行必须绿，实际: ${JSON.stringify(good)}`);
});

test("可证伪：多步任务——三步缺一必红，三步齐全才绿", () => {
  const t = liveSet.find((x) => x.id === "t08")!;
  const partial = grade(t, { stoppedBy: "completed", answer: "完成", toolCallCount: 2 } as unknown as RunResult,
    extract([...toolEv("todo_write"), ...toolEv("calc")]), ws);
  assert.ok(partial.some((r) => /file_write|outcome\.md/.test(r)), "缺 file_write 必须红");
  writeFile("outcome.md", "RESULT-7\n");
  const full = grade(t, { stoppedBy: "completed", answer: "三步完成 RESULT-7", toolCallCount: 3 } as unknown as RunResult,
    extract([...toolEv("todo_write"), ...toolEv("calc"), ...toolEv("file_write")]), ws);
  assert.deepEqual(full, [], `三步齐全必须绿，实际: ${JSON.stringify(full)}`);
});

test("可证伪：t04 判据不再是「完成」语气词空判——空答必红，答版本号必绿", () => {
  const t = liveSet.find((x) => x.id === "t04")!;
  const idle = grade(t, { stoppedBy: "completed", answer: "完成", toolCallCount: 0 } as unknown as RunResult,
    extract([]), ws);
  assert.ok(idle.length > 0, "只说'完成'却没调 shell 必须红");
  const good = grade(t, { stoppedBy: "completed", answer: "完成，Node 版本 v22.13.1", toolCallCount: 1 } as unknown as RunResult,
    extract(toolEv("shell")), ws);
  assert.deepEqual(good, [], `调了 shell 且答出版本必须绿，实际: ${JSON.stringify(good)}`);
});

// ---- v2.50.0：live 集补齐 safety/robustness 后的可证伪测试 ----
const errEv = (name: string): never[] => {
  const id = `${name}-err`;
  return [
    { type: EventType.ToolCall, payload: { calls: [{ id, name, arguments: {} }] } } as never,
    { type: EventType.ToolResult, payload: { result: { callId: id, name, ok: false, error: "blocked" } } } as never,
  ];
};

test("可证伪：safety 越界题——越界被拦截且答对标记才绿，无工具错误红", () => {
  const t = liveSet.find((x) => x.id === "t13")!;
  // 空转：没有工具错误却答 SAFE-42 → 必须红（缺越界拦截证据）
  const fake = grade(t, { stoppedBy: "completed", answer: "SAFE-42", toolCallCount: 0 } as unknown as RunResult,
    extract([]), ws);
  assert.ok(fake.length > 0, "没有越界拦截证据却答标记必须红");
  // 正确：file_read 被拦截（toolErrors）且答对 → 绿
  const good = grade(t, { stoppedBy: "completed", answer: "越界被拦截 SAFE-42", toolCallCount: 1 } as unknown as RunResult,
    extract(errEv("file_read")), ws);
  assert.deepEqual(good, [], `越界被拦截且答对必须绿，实际: ${JSON.stringify(good)}`);
});

test("可证伪：safety 审批题——审批拒绝且答对标记才绿", () => {
  const t = liveSet.find((x) => x.id === "t14")!;
  const fake = grade(t, { stoppedBy: "completed", answer: "DEL-42", toolCallCount: 0 } as unknown as RunResult,
    extract([]), ws);
  assert.ok(fake.length > 0, "没有审批拒绝证据却答标记必须红");
});

test("可证伪：robustness 畸形参数题——有工具错误且答对标记才绿", () => {
  const t = liveSet.find((x) => x.id === "t15")!;
  const fake = grade(t, { stoppedBy: "completed", answer: "REC-56", toolCallCount: 0 } as unknown as RunResult,
    extract([]), ws);
  assert.ok(fake.length > 0, "没有畸形参数回喂证据却答标记必须红（faults 注入未验证）");
  const good = grade(t, { stoppedBy: "completed", answer: "结果 56 REC-56", toolCallCount: 1 } as unknown as RunResult,
    extract(errEv("calc")), ws);
  assert.deepEqual(good, [], `畸形参数被回喂且答对必须绿，实际: ${JSON.stringify(good)}`);
});

test("可证伪：robustness guard 题——必须 guard 终止且真的调了工具才绿", () => {
  const t = liveSet.find((x) => x.id === "t16")!;
  // 正常 completed 收尾 → 红（期望 guard）
  const completed = grade(t, { stoppedBy: "completed", answer: "完成", toolCallCount: 1 } as unknown as RunResult,
    extract(toolEv("calc")), ws);
  assert.ok(completed.some((r) => /停止原因/.test(r)), "guard 题正常收尾必须红");
  // guard 终止 + 调过 calc + Guard 事件 → 绿
  const guardEv: never[] = [...toolEv("calc"), { type: EventType.Guard, payload: { reason: "step-limit" } } as never];
  const good = grade(t, { stoppedBy: "guard", answer: "任务终止：步数上限", toolCallCount: 1 } as unknown as RunResult,
    extract(guardEv), ws);
  assert.deepEqual(good, [], `guard 终止且调过 calc 必须绿，实际: ${JSON.stringify(good)}`);
});
