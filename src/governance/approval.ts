/**
 * L6 治理层 · 统一人工中断（HITL）：审批 + 阻塞式提问
 *
 * AG-UI 式中断原语：每个中断带全局唯一 id、rootSessionId、subagentRunId、
 * reason/responseSchema/expiresAt；pending 按 id 精确 resolve 且幂等。
 * 事件沿用 approval.request / approval.resolved，payload 携带完整中断描述，
 * 使父会话 SSE 能汇总多个子 Agent 的并发中断，不破坏既有审计口径。
 */
import { newId, EventType } from "../kernel/events.ts";
import type { EventBus } from "../kernel/events.ts";
import type { EventDraft } from "../kernel/events.ts";

export const ApprovalDecision = {
  Approve: "approve",
  Deny: "deny",
  Always: "always",
} as const;
export type ApprovalDecision = (typeof ApprovalDecision)[keyof typeof ApprovalDecision];

export const InterruptKind = {
  ToolCall: "tool_call",
  InputRequired: "input_required",
} as const;
export type InterruptKind = (typeof InterruptKind)[keyof typeof InterruptKind];

export interface InterruptOutcome {
  status: "approved" | "denied" | "answered" | "cancelled";
  decision?: ApprovalDecision;
  answer?: string;
  reason?: string;
}

export interface ApprovalRequest {
  id: string;
  /** 发起会话（子 Agent 为子 sessionId）。 */
  sessionId: string;
  /** 根会话 ID：前端订阅入口，多个子 Agent 的中断都汇到这里。 */
  rootSessionId: string;
  /** 子 Agent 归属标识（depth>0 时等于 sessionId），对应 AG-UI subagentRunId。 */
  subagentRunId?: string;
  toolName: string;
  toolCallId?: string;
  arguments: Record<string, unknown>;
  reason: string;
  kind: InterruptKind;
  question?: string;
  responseSchema?: Record<string, unknown>;
  createdAt: string;
  expiresAt: string;
  status: "pending" | ApprovalDecision | "answered" | "cancelled";
}

interface Pending {
  request: ApprovalRequest;
  resolve: (o: InterruptOutcome) => void;
}

export interface ApprovalManagerOptions {
  bus: EventBus;
  record: (draft: EventDraft) => import("../kernel/events.ts").Event;
  /** headless / CI 模式：自动批准审批，提问不阻塞并降级为上浮结论。 */
  autoApprove?: boolean;
  /** 中断超时（毫秒），超时审批按拒绝、提问按 cancelled 显式收口。 */
  timeoutMs?: number;
}

export class ApprovalManager {
  private readonly bus: EventBus;
  private readonly record: (draft: EventDraft) => void;
  private readonly pending = new Map<string, Pending>();
  private readonly alwaysAllowed = new Set<string>();
  private readonly timeoutMs: number;
  private autoApprove: boolean;
  private onRequestListener?: (req: ApprovalRequest) => void;

  constructor(options: ApprovalManagerOptions) {
    this.bus = options.bus;
    this.record = options.record;
    this.autoApprove = options.autoApprove ?? false;
    this.timeoutMs = options.timeoutMs ?? 120000;
  }

  setAutoApprove(v: boolean): void {
    this.autoApprove = v;
  }

  get isAutoApprove(): boolean {
    return this.autoApprove;
  }

  /** UI 订阅：有新中断请求时推送。 */
  onRequest(fn: (req: ApprovalRequest) => void): () => void {
    this.onRequestListener = fn;
    return () => {
      if (this.onRequestListener === fn) this.onRequestListener = undefined;
    };
  }

  private key(sessionId: string, toolName: string): string {
    return `${sessionId}::${toolName}`;
  }

  isAlwaysAllowed(sessionId: string, toolName: string): boolean {
    return this.alwaysAllowed.has(this.key(sessionId, toolName));
  }

  private open(input: {
    sessionId: string;
    rootSessionId?: string;
    subagentRunId?: string;
    turn: number;
    step: number;
    toolName: string;
    toolCallId?: string;
    arguments: Record<string, unknown>;
    reason: string;
    kind: InterruptKind;
    question?: string;
    responseSchema?: Record<string, unknown>;
    signal?: AbortSignal;
  }): Promise<InterruptOutcome> {
    const rootSessionId = input.rootSessionId ?? input.sessionId;
    const now = Date.now();
    const req: ApprovalRequest = {
      id: newId("intr"),
      sessionId: input.sessionId,
      rootSessionId,
      ...(input.subagentRunId ? { subagentRunId: input.subagentRunId } : {}),
      toolName: input.toolName,
      ...(input.toolCallId ? { toolCallId: input.toolCallId } : {}),
      arguments: input.arguments,
      reason: input.reason,
      kind: input.kind,
      ...(input.question ? { question: input.question } : {}),
      ...(input.responseSchema ? { responseSchema: input.responseSchema } : {}),
      createdAt: new Date(now).toISOString(),
      expiresAt: new Date(now + this.timeoutMs).toISOString(),
      status: "pending",
    };
    // 先登记 pending 再通知 UI：否则编程式/同步 resolve 会找不到请求。
    const promise = new Promise<InterruptOutcome>((resolve) => {
      const timer = setTimeout(() => {
        this.finish(req.id, req.kind === InterruptKind.InputRequired
          ? { status: "cancelled", reason: "等待用户回答超时" }
          : { status: "denied", decision: ApprovalDecision.Deny, reason: "审批超时，按拒绝处理" });
      }, this.timeoutMs);
      this.pending.set(req.id, {
        request: req,
        resolve: (o) => { clearTimeout(timer); resolve(o); },
      });
    });
    if (input.signal) {
      if (input.signal.aborted) this.finish(req.id, { status: "cancelled", reason: "任务已取消" });
      else input.signal.addEventListener("abort", () => this.finish(req.id, { status: "cancelled", reason: "任务已取消" }), { once: true });
    }
    const event = this.record({
      sessionId: req.sessionId,
      rootSessionId: req.rootSessionId,
      turn: input.turn,
      step: input.step,
      type: EventType.ApprovalRequest,
      payload: { request: req },
    });
    void this.bus.emit(event);
    this.onRequestListener?.(req);
    return promise;
  }

  /** 工具审批入口：返回决策（取消/超时统一映射为 deny，保持既有调用方契约）。 */
  async request(input: {
    sessionId: string;
    rootSessionId?: string;
    subagentRunId?: string;
    turn: number;
    step: number;
    toolName: string;
    toolCallId?: string;
    arguments: Record<string, unknown>;
    reason: string;
    signal?: AbortSignal;
  }): Promise<ApprovalDecision> {
    if (input.signal?.aborted) return ApprovalDecision.Deny;
    if (this.isAlwaysAllowed(input.sessionId, input.toolName)) return ApprovalDecision.Approve;
    if (this.autoApprove) return ApprovalDecision.Approve;
    const o = await this.open({ ...input, kind: InterruptKind.ToolCall });
    return o.decision ?? ApprovalDecision.Deny;
  }

  /** 阻塞式提问入口：按中断 id 精确回收答案，不阻塞时由调用方降级。 */
  ask(input: {
    sessionId: string;
    rootSessionId?: string;
    subagentRunId?: string;
    turn: number;
    step: number;
    question: string;
    signal?: AbortSignal;
  }): Promise<InterruptOutcome> {
    if (input.signal?.aborted) return Promise.resolve({ status: "cancelled", reason: "任务已取消" });
    if (this.autoApprove) return Promise.resolve({ status: "cancelled", reason: "headless 模式不阻塞提问" });
    return this.open({
      sessionId: input.sessionId,
      rootSessionId: input.rootSessionId,
      subagentRunId: input.subagentRunId,
      turn: input.turn,
      step: input.step,
      toolName: "ask_user",
      arguments: { question: input.question },
      reason: "需要用户补充信息或做出决策",
      kind: InterruptKind.InputRequired,
      question: input.question,
      responseSchema: { type: "object", properties: { answer: { type: "string" } }, required: ["answer"] },
      signal: input.signal,
    });
  }

  /** 统一中断应答入口：按 id 精确 resolve，重复提交返回 false（幂等）。 */
  respond(id: string, input: { decision?: ApprovalDecision; answer?: string; note?: string }): boolean {
    const p = this.pending.get(id);
    if (!p) return false;
    if (p.request.kind === InterruptKind.InputRequired) {
      return typeof input.answer === "string"
        ? this.finish(id, { status: "answered", answer: input.answer })
        : this.finish(id, { status: "cancelled", reason: input.note ?? "用户跳过提问" });
    }
    const decision = input.decision ?? ApprovalDecision.Deny;
    return this.finish(id, {
      status: decision === ApprovalDecision.Deny ? "denied" : "approved",
      decision,
      reason: input.note,
    });
  }

  answer(id: string, answer: string): boolean {
    return this.respond(id, { answer });
  }

  resolve(id: string, decision: ApprovalDecision, note?: string): boolean {
    return this.respond(id, { decision, note });
  }

  private finish(id: string, outcome: InterruptOutcome): boolean {
    const p = this.pending.get(id);
    if (!p) return false;
    p.request.status = outcome.status === "answered" ? "answered"
      : outcome.status === "cancelled" ? "cancelled"
      : (outcome.decision ?? ApprovalDecision.Deny);
    this.pending.delete(id);
    if (outcome.decision === ApprovalDecision.Always) {
      this.alwaysAllowed.add(this.key(p.request.sessionId, p.request.toolName));
    }
    const event = this.record({
      sessionId: p.request.sessionId,
      rootSessionId: p.request.rootSessionId,
      turn: 0,
      step: 0,
      type: EventType.ApprovalResolved,
      payload: {
        id,
        decision: outcome.decision ?? (outcome.status === "answered" ? "answered" : "deny"),
        status: outcome.status,
        ...(outcome.answer !== undefined ? { answer: outcome.answer } : {}),
        ...(outcome.reason ? { reason: outcome.reason } : {}),
        toolName: p.request.toolName,
        sessionId: p.request.sessionId,
        rootSessionId: p.request.rootSessionId,
        ...(p.request.subagentRunId ? { subagentRunId: p.request.subagentRunId } : {}),
      },
    });
    void this.bus.emit(event);
    p.resolve(outcome);
    return true;
  }

  /** 按根会话列出全部未完成中断（含子 Agent），用于前端全量覆盖契约。 */
  list(rootSessionId?: string): ApprovalRequest[] {
    return [...this.pending.values()]
      .map((p) => p.request)
      .filter((r) => !rootSessionId || r.sessionId === rootSessionId || r.rootSessionId === rootSessionId);
  }

  clearSession(sessionId: string): void {
    for (const [id, p] of this.pending) {
      if (p.request.sessionId === sessionId || p.request.rootSessionId === sessionId) {
        this.finish(id, p.request.kind === InterruptKind.InputRequired
          ? { status: "cancelled", reason: "会话结束" }
          : { status: "denied", decision: ApprovalDecision.Deny, reason: "会话结束" });
      }
    }
    for (const k of this.alwaysAllowed) {
      if (k.startsWith(`${sessionId}::`)) this.alwaysAllowed.delete(k);
    }
  }
}
