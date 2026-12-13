/** L0 内核 · Trajectory（只增不改会话日志）：单行原子追加 + fsync；容忍残缺末行；支持回放/恢复/分叉。 */
import { openSync, writeSync, fsyncSync, closeSync, readFileSync, existsSync, mkdirSync, writeFileSync, renameSync, statSync } from "node:fs";
import { basename, dirname, extname, join } from "node:path";
import { EventType, eventsToMessages } from "./events.ts";
import type { Event, EventDraft, Message, ToolCall, ToolResult, Usage } from "./events.ts";

export interface TrajectoryStats {
  events: number;
  toolCalls: number;
  toolErrors: number;
  inputTokens: number;
  outputTokens: number;
  lastTs?: string;
  firstTs?: string;
}

export class Trajectory {
  readonly path: string;
  private fd: number;
  private seq: number;
  private closed = false;

  constructor(path: string) {
    this.path = path;
    mkdirSync(dirname(path), { recursive: true });
    this.seq = 0;
    if (existsSync(path)) {
      for (const e of this.readRaw()) this.seq = Math.max(this.seq, e.seq);
    }
    this.fd = openSync(path, "a");
  }

  /** 原子追加一条事件。返回完整 Event（含 seq / ts）。 */
  append(draft: EventDraft): Event {
    if (this.closed) throw new Error(`Trajectory 已关闭: ${this.path}`);
    this.seq += 1;
    const event: Event = {
      seq: this.seq,
      ts: new Date().toISOString(),
      ...draft,
    };
    const line = JSON.stringify(event) + "\n";
    writeSync(this.fd, line);
    fsyncSync(this.fd);
    return event;
  }

  /** 读取合法事件，跳过残缺末行（崩溃恢复）。 */
  private readRaw(): Event[] {
    if (!existsSync(this.path)) return [];
    const buf = readFileSync(this.path, "utf8");
    const out: Event[] = [];
    for (const line of buf.split("\n")) {
      if (!line.trim()) continue;
      try {
        const obj = JSON.parse(line) as Event;
        if (typeof obj.seq === "number" && typeof obj.type === "string") out.push(obj);
      } catch {
        // 残缺末行：忽略
      }
    }
    return out;
  }

  events(): Event[] {
    return this.readRaw();
  }

  messages(): Message[] {
    return eventsToMessages(this.events());
  }

  ofType(type: EventType): Event[] {
    return this.events().filter((e) => e.type === type);
  }

  /** 分叉：复制日志前缀到新文件，返回新 Trajectory。原会话不受影响。 */
  fork(newPath: string, uptoSeq?: number): Trajectory {
    mkdirSync(dirname(newPath), { recursive: true });
    const lines = this.events()
      .filter((e) => uptoSeq === undefined || e.seq <= uptoSeq)
      .map((e) => JSON.stringify(e) + "\n")
      .join("");
    // 先写临时文件再原子替换，避免分叉出半成品
    const tmp = `${newPath}.tmp`;
    writeFileSync(tmp, lines);
    renameSync(tmp, newPath);
    return new Trajectory(newPath);
  }

  stats(): TrajectoryStats {
    const all = this.events();
    let toolCalls = 0;
    let toolErrors = 0;
    let inputTokens = 0;
    let outputTokens = 0;
    for (const e of all) {
      if (e.type === "tool.call") toolCalls += 1;
      if (e.type === "tool.result" && (e.payload.result as { ok?: boolean } | undefined)?.ok === false) toolErrors += 1;
      const u = e.usage as Usage | undefined;
      if (u) {
        inputTokens += u.inputTokens;
        outputTokens += u.outputTokens;
      }
    }
    return {
      events: all.length,
      toolCalls,
      toolErrors,
      inputTokens,
      outputTokens,
      ...(all.length > 0 ? { firstTs: all[0]!.ts, lastTs: all[all.length - 1]!.ts } : {}),
    };
  }

  get lastSeq(): number {
    return this.seq;
  }

  close(): void {
    if (this.closed) return;
    this.closed = true;
    try {
      fsyncSync(this.fd);
    } catch {
      // fd 可能已失效
    }
    try {
      closeSync(this.fd);
    } catch {
      // ignore
    }
  }
}

/** 工具结果 / 事件写入时统一裁剪超长输出，避免打爆上下文。 */
export function truncate(text: string, maxChars: number): { text: string; truncated: boolean } {
  if (text.length <= maxChars) return { text, truncated: false };
  return {
    text: `${text.slice(0, maxChars)}\n…[已截断 ${text.length - maxChars} 字符]`,
    truncated: true,
  };
}

/** 产物：从只增事件流投影出的"成功写入的文件"，是 Trajectory 的派生视图，不是第二套状态源。 */
export interface Artifact {
  path: string; name: string; ext: string; sizeBytes: number;
  mime: string; turn: number; seq: number; preview: string | null; missing: boolean;
}
const WRITE_TOOLS = new Set(["file_write", "file_edit", "apply_patch", "video_generate", "image_generate", "text_to_speech"]);
const MIME: Record<string, string> = {
  ".md": "text/markdown", ".txt": "text/plain", ".csv": "text/csv", ".json": "application/json",
  ".html": "text/html", ".ts": "text/typescript", ".js": "text/javascript", ".py": "text/x-python",
  ".xml": "application/xml", ".yaml": "text/yaml", ".yml": "text/yaml",
  ".mp4": "video/mp4", ".webm": "video/webm", ".mov": "video/quicktime", ".m4v": "video/x-m4v",
  ".png": "image/png", ".jpg": "image/jpeg", ".jpeg": "image/jpeg", ".gif": "image/gif", ".webp": "image/webp",
  ".wav": "audio/wav", ".mp3": "audio/mpeg", ".m4a": "audio/mp4", ".ogg": "audio/ogg",
};
/** 供 HTTP 产物预览复用同一 MIME 真值源，避免前端与 API 各写一份。 */
export function mimeOf(p: string): string { return MIME[extname(p)] ?? "application/octet-stream"; }
/** 产物账本：配对 write 类 tool.call 路径与 ok 的 tool.result；读失败标 missing 不伪造；完全由事件+文件推导，无第二状态源。 */
export function projectArtifacts(events: readonly Event[], workspace: string, maxPreview = 4000): Artifact[] {
  const written = new Map<string, { path: string; turn: number }>();
  for (const e of events) {
    if (e.type !== EventType.ToolCall) continue;
    for (const c of (e.payload.calls as ToolCall[] | undefined) ?? []) {
      const p = c.arguments?.path;
      if (WRITE_TOOLS.has(c.name) && typeof p === "string" && p) written.set(c.id, { path: p, turn: e.turn });
    }
  }
  const out: Artifact[] = [];
  for (const e of events) {
    if (e.type !== EventType.ToolResult) continue;
    const r = e.payload.result as ToolResult | undefined;
    const call = r && written.get(r.callId);
    if (!r?.ok || !call) continue;
    const abs = join(workspace, call.path);
    let sizeBytes = 0, preview: string | null = null, missing = false;
    try {
      const st = statSync(abs); sizeBytes = st.size;
      if (st.size <= 512 * 1024 && /^(text\/|application\/(json|xml))/.test(mimeOf(call.path))) preview = readFileSync(abs, "utf8").slice(0, maxPreview);
    } catch { missing = true; }
    out.push({ path: call.path, name: basename(call.path), ext: extname(call.path), sizeBytes, mime: mimeOf(call.path), turn: call.turn, seq: e.seq, preview, missing });
  }
  return out;
}

