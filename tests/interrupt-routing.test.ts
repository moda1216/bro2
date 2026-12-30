/**
 * bro2 · 统一中断与多子 Agent 并发提问路由契约（v2.51.5）
 *
 * 对应 AG-UI 式中断 + Claude Code 式 headless 降级：
 *  - 多个子 Agent 并发 ask_user，按唯一 interrupt id 精确回收各自答案，不串台；
 *  - 子 Agent 事件带 rootSessionId 上浮到父会话 SSE，前端队列全量覆盖；
 *  - 审批/提问分离：超时审批 deny、提问 cancelled；幂等；headless 不阻塞。
 */
import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { createAgentOS } from "../src/index.ts";
import type { RuntimeConfig } from "../src/kernel/runtime.ts";
import { MockProvider } from "../src/models/mock.ts";
import type { MockStep } from "../src/models/mock.ts";
import { EventBus } from "../src/kernel/events.ts";
import type { Event, EventDraft } from "../src/kernel/events.ts";
import { ApprovalDecision, ApprovalManager, InterruptKind } from "../src/governance/approval.ts";
import type { ApprovalRequest } from "../src/governance/approval.ts";
import { startServer } from "../src/interfaces/api.ts";
import type { AddressInfo } from "node:net";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");

function makeOS(
  t: { after: (fn: () => void | Promise<void>) => void },
  opts: { providerOverride?: MockProvider; autoApprove?: boolean; config?: Record<string, unknown> } = {},
) {
  const tmp = mkdtempSync(join(tmpdir(), "agentos-intr-"));
  const ws = join(tmp, "ws");
  const config = {
    storage: { dir: tmp },
    permission: { workspace: ws, allowedPaths: [ws] },
    ...(opts.config ?? {}),
  } as unknown as Partial<RuntimeConfig>;
  const os = createAgentOS({
    root: ROOT, evolvedState: false, plugins: [],
    autoApprove: opts.autoApprove ?? false, config,
    ...(opts.providerOverride ? { providerOverride: opts.providerOverride } : {}),
  });
  t.after(async () => { await os.shutdown(); rmSync(tmp, { recursive: true, force: true }); });
  return { os, tmp, ws };
}

/** 根会话派生 A/B 两个子 Agent，各自调用 ask_user 提问并依据回答给结论。 */
function complexScript(): (req: import("../src/models/base.ts").LLMRequest, stepIndex: number) => MockStep {
  return (req, stepIndex) => {
    const user = [...req.messages].reverse().find((m) => m.role === "user")?.content ?? "";
    const tool = [...req.messages].reverse().find((m) => m.role === "tool");
    if (user.includes("并行调研")) {
      if (stepIndex === 0) return {
        content: "并行派生两个子 Agent",
        toolCalls: [{ name: "delegate", arguments: { tasks: [
          { task: "调研 A：请就配色方案提问", preset: "researcher" },
          { task: "调研 B：请就预算上限提问", preset: "researcher" },
        ] } }],
      };
      return { content: "汇总结果：" + (tool?.content ?? "").slice(0, 800), toolCalls: [] };
    }
    if (user.includes("调研 A")) {
      if (tool?.content?.startsWith("用户回答：")) return { content: "A 结论：" + tool.content.slice(5), toolCalls: [] };
      return { content: "需要确认配色", toolCalls: [{ name: "ask_user", arguments: { question: "A 选蓝色还是绿色？" } }] };
    }
    if (user.includes("调研 B")) {
      if (tool?.content?.startsWith("用户回答：")) return { content: "B 结论：" + tool.content.slice(5), toolCalls: [] };
      return { content: "需要确认预算", toolCalls: [{ name: "ask_user", arguments: { question: "B 预算是多少？" } }] };
    }
    return { content: "完成", toolCalls: [] };
  };
}

async function readSSE(res: Response, onEvent: (ev: string, obj: Record<string, unknown>) => void): Promise<void> {
  const reader = res.body!.getReader();
  const dec = new TextDecoder();
  let buf = "";
  while (true) {
    const { done, value } = await reader.read();
    if (done) break;
    buf += dec.decode(value, { stream: true });
    let i: number;
    while ((i = buf.indexOf("\n\n")) >= 0) {
      const block = buf.slice(0, i); buf = buf.slice(i + 2);
      let ev = "message", data = "";
      for (const line of block.split("\n")) {
        if (line.startsWith("event:")) ev = line.slice(6).trim();
        else if (line.startsWith("data:")) data += line.slice(5).trim();
      }
      if (!data || data.startsWith(":")) continue;
      try { onEvent(ev, JSON.parse(data) as Record<string, unknown>); } catch { /* 忽略半块 */ }
    }
  }
}

test("复杂 case：2 个子 Agent 并发提问，按 ID 乱序回填精确回收不串台，事件上浮父会话", async (t) => {
  const { os } = makeOS(t, { providerOverride: new MockProvider({ script: complexScript() }) });
  const server = await startServer(os, { host: "127.0.0.1", port: 0 });
  t.after(() => new Promise<void>((r) => server.close(() => r())));
  const port = (server.address() as AddressInfo).port;
  const base = `http://127.0.0.1:${port}`;

  const pending: ApprovalRequest[] = [];
  os.approvals.onRequest((req) => pending.push(req));

  const sseEvents: Array<{ ev: string; obj: Record<string, unknown> }> = [];
  const chatDone = new Promise<Record<string, unknown>>((resolveDone, rejectDone) => {
    void fetch(`${base}/api/chat`, {
      method: "POST", headers: { "content-type": "application/json" },
      body: JSON.stringify({ text: "并行调研" }),
    }).then(async (res) => {
      assert.equal(res.status, 200);
      await readSSE(res, (ev, obj) => {
        sseEvents.push({ ev, obj });
        if (ev === "done") resolveDone(obj);
      });
    }).catch(rejectDone);
  });

  // 等待两个并发中断都进入 pending（由两个子 Agent 分别发起）
  const deadline = Date.now() + 8000;
  while (pending.length < 2 && Date.now() < deadline) await new Promise((r) => setTimeout(r, 10));
  assert.equal(pending.length, 2, "应同时存在两个子 Agent 的未完成中断");
  const [a, b] = pending;
  assert.ok(a && b);
  assert.equal(a.kind, InterruptKind.InputRequired);
  assert.equal(b.kind, InterruptKind.InputRequired);
  assert.notEqual(a.id, b.id);
  assert.ok(a.subagentRunId && b.subagentRunId && a.subagentRunId !== b.subagentRunId);
  assert.equal(a.sessionId, a.subagentRunId);
  assert.equal(b.sessionId, b.subagentRunId);
  assert.equal(a.rootSessionId, b.rootSessionId);
  assert.match(a.question ?? "", /A 选蓝色/);
  assert.match(b.question ?? "", /B 预算/);
  assert.equal(a.responseSchema?.required?.[0], "answer");

  // 通过统一中断 API 按 ID 乱序回填：先 B 后 A，验证精确路由
  const rB = await fetch(`${base}/api/interruptions/${encodeURIComponent(b.id)}`, {
    method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ answer: "3000元" }),
  });
  assert.equal((await rB.json() as { ok: boolean }).ok, true);
  const rA = await fetch(`${base}/api/interruptions/${encodeURIComponent(a.id)}`, {
    method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ answer: "蓝色" }),
  });
  assert.equal((await rA.json() as { ok: boolean }).ok, true);
  // 幂等：重复应答返回 404
  const rDup = await fetch(`${base}/api/interruptions/${encodeURIComponent(a.id)}`, {
    method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ answer: "覆盖" }),
  });
  assert.equal(rDup.status, 404);

  const done = await chatDone;
  const answer = String(done.answer ?? "");
  assert.match(answer, /A 结论：蓝色/, "A 的答案必须回到 A 的子 Agent");
  assert.match(answer, /B 结论：3000元/, "B 的答案必须回到 B 的子 Agent");

  const rootId = a.rootSessionId;
  const events = sseEvents.filter((x) => x.ev === "event").map((x) => x.obj as unknown as Event);
  const lifted = events.filter((e) => e.sessionId !== rootId && (e as Event & { rootSessionId?: string }).rootSessionId === rootId);
  assert.ok(lifted.some((e) => e.type === "approval.request"), "父对话 SSE 必须收到子 Agent 中断");
  assert.ok(lifted.some((e) => e.type === "approval.resolved"), "父对话 SSE 必须收到子 Agent 中断回收");
  assert.ok(lifted.some((e) => e.type === "tool.call" && JSON.stringify(e.payload).includes("ask_user")));
  const reqIds = events.filter((e) => e.type === "approval.request").map((e) => (e.payload.request as ApprovalRequest).id);
  const resIds = events.filter((e) => e.type === "approval.resolved").map((e) => String(e.payload.id));
  assert.ok(reqIds.includes(a.id) && reqIds.includes(b.id));
  assert.ok(resIds.includes(a.id) && resIds.includes(b.id));
  const list = await (await fetch(`${base}/api/interruptions?rootSessionId=${encodeURIComponent(rootId)}`)).json() as { interrupts: unknown[] };
  assert.equal(list.interrupts.length, 0, "全量回收后不应残留未完成中断");
});

test("统一中断管理器：并发审批/提问、超时与取消显式收口、幂等", async () => {
  const bus = new EventBus();
  let seq = 0;
  const drafts: EventDraft[] = [];
  const record = (d: EventDraft): Event => { drafts.push(d); return { ...d, seq: ++seq, ts: new Date().toISOString() }; };
  const am = new ApprovalManager({ bus, record, autoApprove: false, timeoutMs: 60 });
  const incoming: ApprovalRequest[] = [];
  am.onRequest((r) => incoming.push(r));

  const pAsk1 = am.ask({ sessionId: "child1", rootSessionId: "root", subagentRunId: "child1", turn: 1, step: 0, question: "Q1" });
  const pAsk2 = am.ask({ sessionId: "child2", rootSessionId: "root", subagentRunId: "child2", turn: 1, step: 0, question: "Q2" });
  const pAppr = am.request({ sessionId: "child3", rootSessionId: "root", subagentRunId: "child3", turn: 1, step: 0, toolName: "shell", arguments: {}, reason: "高危" });
  assert.equal(incoming.length, 3);
  assert.equal(new Set(incoming.map((x) => x.id)).size, 3);
  assert.equal(am.list("root").length, 3, "按根会话列出全部并发中断");

  const [i1, i2, i3] = incoming;
  assert.equal(am.answer(i1!.id, "答案1"), true);
  assert.equal(am.answer(i1!.id, "覆盖"), false, "已回收的中断不可覆盖");
  assert.equal(am.resolve(i3!.id, ApprovalDecision.Approve), true);
  assert.equal((await pAsk1).answer, "答案1");
  assert.equal((await pAppr), ApprovalDecision.Approve);
  assert.equal((await pAsk2).status, "cancelled", "提问超时显式 cancelled，而非静默 deny");
  assert.equal(am.list("root").length, 0);
  assert.ok(drafts.some((d) => d.type === "approval.request" && (d.rootSessionId === "root")));
  assert.ok(drafts.some((d) => d.type === "approval.resolved" && d.payload.status === "cancelled"));

  const ac = new AbortController();
  const pCancel = am.ask({ sessionId: "child4", rootSessionId: "root", turn: 1, step: 0, question: "Q4", signal: ac.signal });
  ac.abort();
  assert.equal((await pCancel).status, "cancelled");
});

test("headless / autoApprove 降级：ask_user 不阻塞，问题写入轨迹作为结论上浮", async (t) => {
  const provider = new MockProvider({ script: [
    { content: "向用户确认", toolCalls: [{ name: "ask_user", arguments: { question: "选 A 还是 B？" } }] },
    { content: "请选择 A 或 B", toolCalls: [] },
  ] });
  const { os } = makeOS(t, { providerOverride: provider, autoApprove: true });
  const s = os.createSession("standard");
  const r = await os.run(s.id, "询问偏好");
  assert.equal(r.stoppedBy, "completed");
  assert.equal(os.approvals.list().length, 0);
  assert.ok(s.trajectory.events().some((e) => e.type === "context.inject" && e.payload.kind === "question" && e.payload.content === "选 A 还是 B？"));
});

test("前端双页面：中断队列、来源标注与按 ID 提交，无单槽位残留", () => {
  for (const file of ["index.html", "classic.html"]) {
    const html = readFileSync(join(ROOT, "src/interfaces/web", file), "utf8");
    assert.ok(!html.includes("state.approvalId"), `${file} 不应保留单槽 approvalId`);
    assert.ok(html.includes("pendingInterrupts"), `${file} 应有中断队列`);
    assert.ok(html.includes("/api/interruptions/"), `${file} 应按中断 ID 提交`);
    assert.ok(html.includes("subagentRunId"), `${file} 应标注子 Agent 来源`);
    assert.ok(html.includes('e.type === "approval.request" || e.type === "approval.resolved"'), `${file} 全局流应触发弹窗`);
    assert.ok(html.includes('const key = `${e.sessionId || ""}:${e.seq || ""}`'), `${file} 双通道去重须带 sessionId，避免不同子 Agent 同 seq 事件互丢`);
    // 校验内联脚本语法
    const script = html.match(/<script>([\s\S]*?)<\/script>/)?.[1] ?? "";
    new Function(script);
  }
});
