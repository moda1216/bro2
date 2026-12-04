/**
 * L0 内核 · 统一事件协议与事件总线
 *
 * 设计要点：整个系统只有一种"事实"——Event。模型的输入、工具的结果、
 * 审批、上下文压缩、子 agent 调度，全部是只增不改的事件流。
 */

export const Role = {
  System: "system",
  User: "user",
  Assistant: "assistant",
  Tool: "tool",
} as const;
export type Role = (typeof Role)[keyof typeof Role];

export const EventType = {
  RunStart: "run.start",
  RunEnd: "run.end",
  UserMessage: "message.user",
  AssistantMessage: "message.assistant",
  Thinking: "thinking",
  ToolCall: "tool.call",
  ToolResult: "tool.result",
  /** 策略层受控修复了畸形工具名/参数（malformedArgs=repair） */
  ToolRepair: "tool.repair",
  /** 终答因缺少工具证据被打回（grounding=require-evidence） */
  GroundingReject: "grounding.reject",
  /** 死循环软警告而非硬终止（loopDetection=advisory） */
  LoopAdvisory: "guard.advisory",
  BudgetAdvisory: "guard.budget-advisory",
  ContextInject: "context.inject",
  Compaction: "context.compaction",
  ApprovalRequest: "approval.request",
  ApprovalResolved: "approval.resolved",
  HookFired: "hook.fired",
  Guard: "guard",
  Error: "error",
  SubAgentStart: "subagent.start",
  SubAgentEnd: "subagent.end",
  Automation: "automation",
  MafTask: "maf.task",
  MafEvolution: "maf.evolution",
  Metrics: "metrics",
} as const;
export type EventType = (typeof EventType)[keyof typeof EventType];

export interface Usage {
  inputTokens: number;
  outputTokens: number;
  totalTokens: number;
}

export const emptyUsage = (): Usage => ({ inputTokens: 0, outputTokens: 0, totalTokens: 0 });

export interface ToolCall {
  id: string;
  name: string;
  arguments: Record<string, unknown>;
}

export interface ToolResult {
  callId: string;
  name: string;
  ok: boolean;
  output?: string;
  error?: string;
  elapsedMs: number;
  truncated?: boolean;
}

/** 多模态输入：data URL（data:image/png;base64,...）或 http(s) URL。content 仍是纯文本，图片走独立字段，不破坏只增事件流。 */
export interface ImagePart { url: string; mimeType?: string; name?: string }
export const MAX_IMAGES = 4;
export const MAX_IMAGE_BYTES = 5 * 1024 * 1024;
/** 多模态载荷校验：拒绝非图片 MIME、超量、超大、非 data/http URL，防止借图片通道注入任意内容。 */
export function normalizeImages(raw: unknown): ImagePart[] {
  if (raw === undefined || raw === null) return [];
  if (!Array.isArray(raw)) throw new Error("images 必须是数组");
  if (raw.length > MAX_IMAGES) throw new Error(`图片数量超过上限 ${MAX_IMAGES}`);
  return raw.map((x) => {
    if (!x || typeof x !== "object") throw new Error("图片项格式非法");
    const u = (x as { url?: unknown }).url;
    if (typeof u !== "string") throw new Error("图片 url 必须是字符串");
    if (!/^data:image\/(png|jpeg|jpg|gif|webp);base64,/i.test(u) && !/^https?:\/\//i.test(u)) throw new Error("图片仅支持 data:image/*;base64 或 http(s) URL");
    if (u.length > MAX_IMAGE_BYTES * 4 / 3) throw new Error(`图片超过大小上限 ${Math.round(MAX_IMAGE_BYTES / 1024 / 1024)}MB`);
    const mimeType = typeof (x as { mimeType?: unknown }).mimeType === "string" ? (x as { mimeType: string }).mimeType : undefined;
    const name = typeof (x as { name?: unknown }).name === "string" ? (x as { name: string }).name : undefined;
    return { url: u, ...(mimeType ? { mimeType } : {}), ...(name ? { name } : {}) };
  });
}
/**
 * 文件输入：把用户上传的文件抽取为可进上下文的文本块。
 * 支持 UTF-8 文本/CSV/Markdown 直读与 data URL（text/*、application/json、application/csv）；
 * PDF 仅在 data URL 且声明可提取文本时给出提示，不伪造 OCR；二进制/扫描件明确拒绝。
 * 抽取结果拼进 message.content，随只增 Trajectory 落盘可回放，不改事件协议。
 */
export interface FilePart { name: string; mimeType?: string; text?: string; url?: string }
export const MAX_FILE_BYTES = 2 * 1024 * 1024;
export const MAX_FILE_CHARS = 200_000; // 约 50k tokens 的保守上限，避免撑爆上下文
export interface FileExtract { text: string; warnings: string[] }
export function extractFileText(raw: unknown): FileExtract {
  if (raw === undefined || raw === null) return { text: "", warnings: [] };
  if (!Array.isArray(raw)) throw new Error("files 必须是数组");
  if (raw.length > 4) throw new Error(`文件数量超过上限 4`);
  const blocks: string[] = [];
  const warnings: string[] = [];
  let total = 0;
  for (const item of raw) {
    if (!item || typeof item !== "object") throw new Error("文件项格式非法");
    const name = String((item as { name?: unknown }).name ?? "unnamed");
    const mimeType = typeof (item as { mimeType?: unknown }).mimeType === "string" ? (item as { mimeType: string }).mimeType : "";
    let content = "";
    const inline = (item as { text?: unknown }).text;
    if (typeof inline === "string") content = inline;
    else {
      const u = (item as { url?: unknown }).url;
      if (typeof u !== "string") { warnings.push(`${name}: 无 text 也无 url，跳过`); continue; }
      const m = /^data:([^;,]+)?(;base64)?,(.*)$/is.exec(u);
      if (!m) { warnings.push(`${name}: 仅支持 data URL 或内联 text，跳过`); continue; }
      const declared = m[1] ?? mimeType;
      const payload = m[3] ?? "";
      if (Buffer.byteLength(payload, "utf8") > MAX_FILE_BYTES) { warnings.push(`${name}: 超过 2MB 上限，跳过`); continue; }
      if (m[2]) {
        try { content = Buffer.from(payload, "base64").toString("utf8"); }
        catch { warnings.push(`${name}: base64 解码失败，跳过`); continue; }
      } else content = decodeURIComponent(payload);
      if (!declared.startsWith("text/") && !/json|csv|markdown|xml|javascript/.test(declared)) {
        warnings.push(`${name}: 非文本类型(${declared || "unknown"})，不伪造内容，跳过`);
        continue;
      }
    }
    if (Buffer.byteLength(content, "utf8") > MAX_FILE_BYTES) { warnings.push(`${name}: 内容超过 2MB，跳过`); continue; }
    if (total + content.length > MAX_FILE_CHARS) {
      content = content.slice(0, Math.max(0, MAX_FILE_CHARS - total));
      warnings.push(`${name}: 超出总字符预算，已截断`);
    }
    total += content.length;
    if (content) blocks.push(`--- 文件: ${name}${mimeType ? ` (${mimeType})` : ""} ---\n${content}\n--- 文件结束: ${name} ---`);
  }
  return { text: blocks.length ? blocks.join("\n\n") + "\n\n" : "", warnings };
}

export interface Message {
  role: Role;
  content: string;
  images?: ImagePart[];
  toolCalls?: ToolCall[];
  toolCallId?: string;
  name?: string;
  reasoning?: string;
}

/** 只增不改的日志条目。所有派生状态（恢复/分叉/统计/回放）都由此重建。 */
export interface Event {
  seq: number;
  ts: string;
  sessionId: string;
  turn: number;
  step: number;
  type: EventType;
  payload: Record<string, unknown>;
  usage?: Usage;
  runId?: string;
  rootRunId?: string;
  parentRunId?: string;
  agentId?: string;
  agentVersion?: string;
  genomeHash?: string;
  verifierVersion?: string;
  causationId?: string;
  correlationId?: string;
}

export type EventDraft = Omit<Event, "seq" | "ts">;

let counter = 0;
export function newId(prefix = "id"): string {
  counter += 1;
  return `${prefix}_${Date.now().toString(36)}_${counter.toString(36)}`;
}

export type EventListener = (event: Event) => void | Promise<void>;

/**
 * 事件总线：订阅者错误被隔离，绝不因某个 UI/插件异常打断主循环。
 * 所有注册返回 disposer，供插件卸载时回滚副作用。
 */
export class EventBus {
  private readonly listeners = new Map<EventType | "*", Set<EventListener>>();
  private readonly errors: Array<{ type: EventType; error: string }> = [];

  on(type: EventType | "*", fn: EventListener): () => void {
    let set = this.listeners.get(type);
    if (!set) {
      set = new Set<EventListener>();
      this.listeners.set(type, set);
    }
    set.add(fn);
    return () => {
      set!.delete(fn);
      if (set!.size === 0) this.listeners.delete(type);
    };
  }

  async emit(event: Event): Promise<void> {
    const targets: EventListener[] = [
      ...(this.listeners.get(event.type) ?? []),
      ...(this.listeners.get("*") ?? []),
    ];
    await Promise.all(
      targets.map(async (fn) => {
        try {
          await fn(event);
        } catch (err) {
          // 错误隔离：记录但不抛出
          this.errors.push({ type: event.type, error: err instanceof Error ? err.message : String(err) });
          if (this.errors.length > 200) this.errors.shift();
        }
      }),
    );
  }

  get subscriberErrors(): ReadonlyArray<{ type: EventType; error: string }> {
    return this.errors;
  }

  get listenerCount(): number {
    let n = 0;
    for (const s of this.listeners.values()) n += s.size;
    return n;
  }
}

/** 把事件流还原为模型可见的消息序列（会话恢复的核心）。 */
export function eventsToMessages(events: readonly Event[]): Message[] {
  const out: Message[] = [];
  for (const e of events) {
    const p = e.payload;
    switch (e.type) {
      case EventType.UserMessage:
        out.push({ role: Role.User, content: String(p.content ?? ""), ...(Array.isArray(p.images) ? { images: p.images as ImagePart[] } : {}) });
        break;
      case EventType.AssistantMessage: {
        const calls = (p.toolCalls as ToolCall[] | undefined) ?? undefined;
        out.push({
          role: Role.Assistant,
          content: String(p.content ?? ""),
          ...(calls && calls.length > 0 ? { toolCalls: calls } : {}),
          ...(p.reasoning ? { reasoning: String(p.reasoning) } : {}),
        });
        break;
      }
      case EventType.ToolResult: {
        const r = p.result as ToolResult | undefined;
        if (r) {
          out.push({
            role: Role.Tool,
            content: r.ok ? (r.output ?? "") : `ERROR: ${r.error ?? "unknown"}`,
            toolCallId: r.callId,
            name: r.name,
          });
        }
        break;
      }
      case EventType.ContextInject:
        out.push({ role: Role.System, content: `[上下文注入] ${String(p.content ?? "")}` });
        break;
      default:
        break;
    }
  }
  return out;
}
