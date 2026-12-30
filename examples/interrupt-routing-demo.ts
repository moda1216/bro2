/**
 * 复杂 case 实录：3 个子 Agent 并发触发 2 个提问 + 1 个高危审批，
 * 完整模拟 Web 前端双通道 SSE + 中断队列 + 按 ID 精确回填，导出可复核轨迹。
 *
 * 运行：node --experimental-strip-types --no-warnings examples/interrupt-routing-demo.ts
 */
import { createAgentOS } from "../src/index.ts";
import { startServer } from "../src/interfaces/api.ts";
import { MockProvider } from "../src/models/mock.ts";
import type { MockStep } from "../src/models/mock.ts";
import type { ApprovalRequest } from "../src/governance/approval.ts";
import type { Event } from "../src/kernel/events.ts";
import { mkdirSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import type { AddressInfo } from "node:net";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const OUT = join(ROOT, "data/bench/external/interrupt-routing/trace.jsonl");
const t0 = Date.now();
const log: Array<Record<string, unknown>> = [];
const traceEvent = (actor: string, action: string, detail: Record<string, unknown>) => {
  const row = { tMs: Date.now() - t0, actor, action, ...detail };
  log.push(row);
  console.log(`[${String(row.tMs).padStart(5)}ms] ${actor.padEnd(12)} ${action} ${JSON.stringify(detail).slice(0, 220)}`);
};

/** 根派生 A/B/C；A/B 各问一个问题，C 触发高危命令审批。 */
const script = (req: import("../src/models/base.ts").LLMRequest, stepIndex: number): MockStep => {
  const user = [...req.messages].reverse().find((m) => m.role === "user")?.content ?? "";
  const tool = [...req.messages].reverse().find((m) => m.role === "tool");
  if (user.includes("并行验收")) {
    if (stepIndex === 0) return {
      content: "并行派生 3 个子 Agent",
      toolCalls: [{ name: "delegate", arguments: { tasks: [
        { task: "调研 A：就配色方案向用户提问", preset: "researcher" },
        { task: "调研 B：就预算上限向用户提问", preset: "researcher" },
        { task: "审计 C：检查高危清理命令", preset: "researcher" },
      ] } }],
    };
    return { content: "最终汇总：\n" + (tool?.content ?? ""), toolCalls: [] };
  }
  if (user.includes("调研 A")) {
    if (tool?.content?.startsWith("用户回答：")) return { content: "A 结论：配色=" + tool.content.slice(5), toolCalls: [] };
    return { content: "需要确认配色", toolCalls: [{ name: "ask_user", arguments: { question: "A 选蓝色还是绿色？" } }] };
  }
  if (user.includes("调研 B")) {
    if (tool?.content?.startsWith("用户回答：")) return { content: "B 结论：预算=" + tool.content.slice(5), toolCalls: [] };
    return { content: "需要确认预算", toolCalls: [{ name: "ask_user", arguments: { question: "B 预算上限是多少？" } }] };
  }
  if (user.includes("审计 C")) {
    if (tool?.content?.includes("用户拒绝")) return { content: "C 结论：高危命令已被用户否决", toolCalls: [] };
    return { content: "请求确认清理命令", toolCalls: [{ name: "shell", arguments: { command: "rm -f /tmp/bro2-demo-nonexistent" } }] };
  }
  return { content: "完成", toolCalls: [] };
};

async function readSSE(res: Response, onEvent: (ev: string, obj: Record<string, unknown>) => void): Promise<void> {
  const reader = res.body!.getReader(), dec = new TextDecoder();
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

const tmp = "/tmp/bro2-intr-demo";
mkdirSync(tmp, { recursive: true });
const os = createAgentOS({
  root: ROOT, evolvedState: false, plugins: [], autoApprove: false,
  providerOverride: new MockProvider({ script }),
  config: {
    storage: { dir: tmp },
    permission: { level: "danger-full-access", workspace: tmp, allowedPaths: [tmp] },
  } as never,
});
const server = await startServer(os, { host: "127.0.0.1", port: 0 });
const port = (server.address() as AddressInfo).port;
const base = `http://127.0.0.1:${port}`;

// 模拟前端 state.pendingInterrupts + state.seenSeq
const queue: ApprovalRequest[] = [];
const seenSeq = new Set<number>();
const sseEvents: Array<{ channel: string; ev: string; obj: Record<string, unknown> }> = [];
let rootSessionId = "";

const enqueue = (req: ApprovalRequest, channel: string) => {
  if (!req?.id || queue.some((x) => x.id === req.id)) return;
  queue.push(req);
  traceEvent("前端队列", "enqueue", {
    channel, id: req.id, kind: req.kind, rootSessionId: req.rootSessionId,
    sessionId: req.sessionId, subagentRunId: req.subagentRunId,
    question: req.question, toolName: req.toolName, pending: queue.length,
  });
};
const dequeue = (id: string, channel: string) => {
  const i = queue.findIndex((x) => x.id === id);
  if (i < 0) return;
  queue.splice(i, 1);
  traceEvent("前端队列", "dequeue", { channel, id, pending: queue.length });
};
const onEvent = (e: Event, channel: string) => {
  // seq 是会话内递增，双通道去重键必须含 sessionId
  const key = `${e.sessionId}:${e.seq}`;
  if (e.seq && seenSeq.has(key)) return;
  if (e.seq) seenSeq.add(key);
  sseEvents.push({ channel, ev: "event", obj: e as unknown as Record<string, unknown> });
  if (e.type === "approval.request") enqueue(e.payload.request as ApprovalRequest, channel);
  else if (e.type === "approval.resolved") dequeue(String(e.payload.id), channel);
};

// 前端双通道：/api/chat 当前对话流 + /api/events/stream 全局流（均带 seq 去重）
const globalSSE = await fetch(`${base}/api/events/stream`);
void readSSE(globalSSE, (ev, obj) => {
  if (ev === "event") onEvent(obj as unknown as Event, "global");
}).catch(() => undefined);

const chatDone = new Promise<Record<string, unknown>>((resolveDone, rejectDone) => {
  void fetch(`${base}/api/chat`, {
    method: "POST", headers: { "content-type": "application/json" },
    body: JSON.stringify({ text: "并行验收" }),
  }).then(async (res) => {
    await readSSE(res, (ev, obj) => {
      if (ev !== "event") sseEvents.push({ channel: "chat", ev, obj });
      if (ev === "session") { rootSessionId = String(obj.sessionId); traceEvent("前端", "session", { rootSessionId }); }
      if (ev === "event") onEvent(obj as unknown as Event, "chat");
      if (ev === "running" && obj.running === false) traceEvent("前端", "chat_done", { rootSessionId });
      if (ev === "done") resolveDone(obj);
    });
  }).catch(rejectDone);
});

const deadline = Date.now() + 10000;
while (queue.length < 3 && Date.now() < deadline) await new Promise((r) => setTimeout(r, 10));
traceEvent("前端队列", "snapshot", { pending: queue.map((x) => ({ id: x.id, kind: x.kind, from: x.subagentRunId, q: x.question, tool: x.toolName })) });

// 乱序按 ID 提交：先 C(deny) → B(3000元) → A(蓝色)
const respond = async (req: ApprovalRequest, body: Record<string, unknown>, label: string) => {
  const r = await fetch(`${base}/api/interruptions/${encodeURIComponent(req.id)}`, {
    method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body),
  });
  traceEvent("前端提交", label, { id: req.id, from: req.subagentRunId, body, http: r.status, resp: await r.json() });
};
const byQuestion = (kw: string) => queue.find((x) => x.question?.includes(kw));
const byTool = (name: string) => queue.find((x) => x.toolName === name);
const c = byTool("shell"), b = byQuestion("预算"), a = byQuestion("蓝色");
if (!a || !b || !c) throw new Error(`并发中断不全: ${JSON.stringify(queue.map((x) => x.id))}`);
await respond(c, { decision: "deny" }, "拒绝高危命令");
await respond(b, { answer: "3000元" }, "回填 B 答案");
await respond(a, { answer: "蓝色" }, "回填 A 答案");

const done = await chatDone;
traceEvent("根 Agent", "final_answer", { answer: String(done.answer ?? "") });
traceEvent("前端队列", "final_state", { pending: queue.length, seenSeq: seenSeq.size, sseEvents: sseEvents.length });

mkdirSync(dirname(OUT), { recursive: true });
writeFileSync(OUT, log.map((x) => JSON.stringify(x)).join("\n") + "\n");
writeFileSync(join(dirname(OUT), "sse-events.jsonl"), sseEvents.map((x) => JSON.stringify(x)).join("\n") + "\n");
await globalSSE.body?.cancel().catch(() => undefined);
server.closeAllConnections?.();
await new Promise<void>((r) => server.close(() => r()));
await os.shutdown();
console.log(`\n轨迹已写入 ${OUT}`);
