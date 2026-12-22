/**
 * 内置工具 · Shell / 计算 / HTTP / 时间
 * calc 使用手写递归下降解析器，绝不使用 eval / new Function。
 */
import { spawn, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { defineTool, RiskLevel } from "../registry.ts";
import type { ToolDef } from "../registry.ts";
import type { PermissionPolicy } from "../../governance/permissions.ts";

export const shell = defineTool({
  name: "shell",
  description: "在工作区沙箱内执行 shell 命令，返回 stdout/stderr。高危命令会被拦截或需审批。",
  risk: RiskLevel.Write,
  pathArgs: ["cwd"],
  parameters: {
    type: "object",
    properties: {
      command: { type: "string", description: "要执行的命令" },
      cwd: { type: "string", description: "工作目录，缺省为工作区根", default: "." },
    },
    required: ["command"],
    additionalProperties: false,
  },
  timeoutMs: 30000,
  handler: (args, ctx) => {
    const chk = ctx.runtime.require<PermissionPolicy>("permissions").validatePath(args.cwd ?? ".");
    if (!chk.ok) throw new Error(chk.reason);
    // detached 建独立进程组；超时/取消用 kill(-pid) 杀整组（含孙进程），杜绝无界计算变孤儿常驻。
    return new Promise<string>((resolve) => {
      const child = spawn("sh", ["-c", args.command], { cwd: chk.resolved, stdio: ["ignore", "pipe", "pipe"], detached: true });
      let out = "", err = "", done = false;
      const killTree = () => { try { if (child.pid) process.kill(-child.pid, "SIGKILL"); } catch { /* 组已退出 */ } };
      const finish = (text: string) => { if (!done) { done = true; clearTimeout(timer); ctx.signal?.removeEventListener("abort", onAbort); resolve(text); } };
      const timer = setTimeout(() => { killTree(); finish("执行失败: 超时 30000ms，已杀整组进程"); }, 30000);
      const onAbort = () => { killTree(); finish("执行失败: 已取消，已杀整组进程"); };
      ctx.signal?.addEventListener("abort", onAbort, { once: true });
      if (ctx.signal?.aborted) onAbort();
      child.stdout?.on("data", (d: Buffer) => { if (out.length < 20000) out += d.toString(); });
      child.stderr?.on("data", (d: Buffer) => { if (err.length < 20000) err += d.toString(); });
      child.on("error", (e) => finish(`执行失败: ${e.message}`));
      child.on("close", (code) => finish(`退出码: ${code}\n--- stdout ---\n${out || "(空)"}${out.length >= 20000 ? "\n…[stdout 已截断]" : ""}\n--- stderr ---\n${err || "(空)"}`));
    });
  },
});

/* ---------------- 安全表达式解析器 ---------------- */
type Tok =
  | { t: "num"; v: number }
  | { t: "op"; v: string }
  | { t: "id"; v: string }
  | { t: "lparen" | "rparen" | "lbracket" | "rbracket" | "comma" };

function tokenize(s: string): Tok[] {
  const out: Tok[] = [];
  let i = 0;
  while (i < s.length) {
    const c = s[i]!;
    if (/\s/.test(c)) { i += 1; continue; }
    if (/[0-9.]/.test(c)) {
      let j = i;
      while (j < s.length && /[0-9.]/.test(s[j]!)) j += 1;
      const n = Number(s.slice(i, j));
      if (!Number.isFinite(n)) throw new Error(`非法数字: ${s.slice(i, j)}`);
      out.push({ t: "num", v: n });
      i = j;
      continue;
    }
    if (/[a-zA-Z_]/.test(c)) {
      let j = i;
      while (j < s.length && /[a-zA-Z0-9_]/.test(s[j]!)) j += 1;
      out.push({ t: "id", v: s.slice(i, j) });
      i = j;
      continue;
    }
    if ("+-*/^%".includes(c)) { out.push({ t: "op", v: c }); i += 1; continue; }
    if (c === "(") { out.push({ t: "lparen" }); i += 1; continue; }
    if (c === ")") { out.push({ t: "rparen" }); i += 1; continue; }
    if (c === "[") { out.push({ t: "lbracket" }); i += 1; continue; }
    if (c === "]") { out.push({ t: "rbracket" }); i += 1; continue; }
    if (c === ",") { out.push({ t: "comma" }); i += 1; continue; }
    throw new Error(`非法字符: ${c}`);
  }
  return out;
}

type Value = number | number[];

const FUNCS: Record<string, (args: Value[]) => number> = {
  sum: (a) => flat(a).reduce((x, y) => x + y, 0),
  avg: (a) => { const v = flat(a); return v.length ? v.reduce((x, y) => x + y, 0) / v.length : 0; },
  min: (a) => Math.min(...flat(a)),
  max: (a) => Math.max(...flat(a)),
  len: (a) => flat(a).length,
  abs: (a) => Math.abs(num(a[0])),
  round: (a) => Math.round(num(a[0])),
  sqrt: (a) => Math.sqrt(num(a[0])),
  pow: (a) => Math.pow(num(a[0]), num(a[1])),
  log: (a) => Math.log(num(a[0])),
};

function flat(a: Value[]): number[] {
  return a.flatMap((v) => (Array.isArray(v) ? v : [v]));
}
function num(v: Value | undefined): number {
  if (v === undefined || Array.isArray(v)) throw new Error("需要标量数值");
  return v;
}

class Parser {
  private readonly toks: Tok[];
  private pos = 0;
  constructor(toks: Tok[]) { this.toks = toks; }
  private peek(): Tok | undefined { return this.toks[this.pos]; }
  private next(): Tok | undefined { return this.toks[this.pos++]; }
  parse(): number {
    const v = this.expr();
    if (this.pos < this.toks.length) throw new Error("表达式末尾有多余内容");
    return num(v);
  }
  private expr(): Value {
    let left = this.term();
    while (true) {
      const t = this.peek();
      if (t?.t === "op" && (t.v === "+" || t.v === "-")) {
        this.next();
        const right = this.term();
        left = t.v === "+" ? num(left) + num(right) : num(left) - num(right);
      } else break;
    }
    return left;
  }
  private term(): Value {
    let left = this.power();
    while (true) {
      const t = this.peek();
      if (t?.t === "op" && (t.v === "*" || t.v === "/" || t.v === "%")) {
        this.next();
        const right = this.power();
        const r = num(right);
        if ((t.v === "/" || t.v === "%") && r === 0) throw new Error("除数为零");
        left = t.v === "*" ? num(left) * r : t.v === "/" ? num(left) / r : num(left) % r;
      } else break;
    }
    return left;
  }
  private power(): Value {
    const base = this.unary();
    const t = this.peek();
    if (t?.t === "op" && t.v === "^") {
      this.next();
      return Math.pow(num(base), num(this.power()));
    }
    return base;
  }
  private unary(): Value {
    const t = this.peek();
    if (t?.t === "op" && (t.v === "-" || t.v === "+")) {
      this.next();
      const v = num(this.unary());
      return t.v === "-" ? -v : v;
    }
    return this.atom();
  }
  private atom(): Value {
    const t = this.next();
    if (!t) throw new Error("表达式意外结束");
    if (t.t === "num") return t.v;
    if (t.t === "op" && t.v === "-") return -num(this.unary());
    if (t.t === "lparen") {
      const v = this.expr();
      const close = this.next();
      if (close?.t !== "rparen") throw new Error("缺少右括号");
      return v;
    }
    if (t.t === "lbracket") {
      const arr: number[] = [];
      if (this.peek()?.t !== "rbracket") {
        while (true) {
          arr.push(num(this.expr()));
          const n = this.peek();
          if (n?.t === "comma") { this.next(); continue; }
          break;
        }
      }
      const close = this.next();
      if (close?.t !== "rbracket") throw new Error("缺少 ]");
      return arr;
    }
    if (t.t === "id") {
      const lower = t.v.toLowerCase();
      if (lower === "pi") return Math.PI;
      if (lower === "e") return Math.E;
      const fn = FUNCS[lower];
      if (!fn) throw new Error(`未知函数或常量: ${t.v}`);
      const open = this.next();
      if (open?.t !== "lparen") throw new Error(`${t.v} 后需要 (`);
      const args: Value[] = [];
      if (this.peek()?.t !== "rparen") {
        while (true) {
          args.push(this.expr());
          const n = this.peek();
          if (n?.t === "comma") { this.next(); continue; }
          break;
        }
      }
      const close = this.next();
      if (close?.t !== "rparen") throw new Error("缺少右括号");
      return fn(args);
    }
    throw new Error(`无法解析: ${JSON.stringify(t)}`);
  }
}

export function safeCalc(expression: string): number {
  return new Parser(tokenize(expression)).parse();
}

export const calc = defineTool({
  name: "calc",
  description: "安全计算数学表达式。支持 + - * / ^ %、括号、数组 [1,2,3] 与函数 sum/avg/min/max/len/abs/round/sqrt/pow/log，常量 pi/e。不使用 eval。",
  risk: RiskLevel.Safe,
  parameters: {
    type: "object",
    properties: { expression: { type: "string", description: "数学表达式，例如 sum([12, 18, 25])" } },
    required: ["expression"],
    additionalProperties: false,
  },
  handler: (args) => {
    try {
      return `${args.expression} = ${safeCalc(args.expression)}`;
    } catch (err) {
      return `计算失败: ${err instanceof Error ? err.message : String(err)}`;
    }
  },
});

export const httpGet = defineTool({
  name: "http_get",
  description: "发起 HTTP GET 请求，返回状态码与响应体（截断）。仅允许 http/https。",
  risk: RiskLevel.Safe,
  parameters: {
    type: "object",
    properties: {
      url: { type: "string", description: "完整 URL" },
      max_chars: { type: "integer", description: "响应体最大字符数", default: 4000, minimum: 100, maximum: 20000 },
    },
    required: ["url"],
    additionalProperties: false,
  },
  timeoutMs: 20000,
  handler: async (args, ctx) => {
    let u: URL;
    try { u = new URL(args.url); } catch { return `非法 URL: ${args.url}`; }
    if (u.protocol !== "http:" && u.protocol !== "https:") return `仅支持 http/https，实际: ${u.protocol}`;
    try {
      const res = await fetch(u.toString(), { ...(ctx.signal ? { signal: ctx.signal } : {}) });
      const text = await res.text();
      const limit = args.max_chars ?? 4000;
      return `HTTP ${res.status} ${res.statusText}\ncontent-type: ${res.headers.get("content-type") ?? "-"}\n\n${text.slice(0, limit)}${text.length > limit ? "\n…[响应已截断]" : ""}`;
    } catch (err) {
      return `请求失败: ${err instanceof Error ? err.message : String(err)}`;
    }
  },
});

export const currentTime = defineTool({
  name: "current_time",
  description: "获取当前 ISO 时间与 Unix 时间戳。",
  risk: RiskLevel.Safe,
  parameters: { type: "object", properties: {}, additionalProperties: false },
  handler: () => `ISO: ${new Date().toISOString()}\nUnix(ms): ${Date.now()}\n时区: ${Intl.DateTimeFormat().resolvedOptions().timeZone}`,
});

/** 图文→视频：无端点 fail-closed；mock 需显式声明，绝不冒充 AI 生成。 */
export const videoGenerate = defineTool({
  name: "video_generate",
  description: "图片 firstFrame + 文字提示生成视频写入 path。需 AGENTOS_VIDEO_ENDPOINT；未配置时仅显式 mode=mock 产出静帧演示（非 AI 生成）。产物进入账本供前端验收。",
  risk: RiskLevel.Write,
  pathArgs: ["path", "firstFrame"],
  parameters: {
    type: "object",
    properties: {
      prompt: { type: "string" }, path: { type: "string" }, firstFrame: { type: "string" },
      duration: { type: "number", default: 4 }, mode: { type: "string", enum: ["live", "mock"], default: "live" },
    },
    required: ["prompt", "path"], additionalProperties: false,
  },
  timeoutMs: 180_000,
  handler: async (args, ctx) => {
    const v = ctx.runtime.require<PermissionPolicy>("permissions").validatePath(String(args.path ?? ""));
    if (!v.ok) throw new Error(v.reason);
    const mode = args.mode === "mock" ? "mock" : "live", ep = process.env.AGENTOS_VIDEO_ENDPOINT;
    if (mode === "live" && !ep) throw new Error("未配置 AGENTOS_VIDEO_ENDPOINT：拒绝伪造视频生成（演示用 mode=mock）");
    let frame = String(args.firstFrame ?? "");
    if (frame && !frame.startsWith("data:") && !frame.startsWith("/")) frame = resolve(dirname(v.resolved), frame);
    const sec = Math.min(15, Math.max(1, Number(args.duration) || 4));
    let origin = "live-endpoint";
    if (mode === "live") {
      const res = await fetch(ep!, { method: "POST", headers: { "content-type": "application/json", ...(process.env.AGENTOS_VIDEO_TOKEN ? { authorization: `Bearer ${process.env.AGENTOS_VIDEO_TOKEN}` } : {}) }, body: JSON.stringify({ prompt: args.prompt, image: frame, duration: sec }), ...(ctx.signal ? { signal: ctx.signal } : {}) });
      if (!res.ok) throw new Error(`视频端点 HTTP ${res.status}`);
      const j = await res.json() as { url?: string; base64?: string };
      const dl = j.url ? await fetch(j.url) : null;
      if (dl && !dl.ok) throw new Error(`视频下载 HTTP ${dl.status}`);
      if (dl) writeFileSync(v.resolved, Buffer.from(await dl.arrayBuffer()));
      else if (j.base64) writeFileSync(v.resolved, Buffer.from(j.base64, "base64"));
      else throw new Error("视频端点未返回 url/base64，拒绝伪造产物");
    } else {
      // 真实消费首帧：把图片字节写成帧序列喂 ffmpeg（不用 -loop，避免静态图卡死），
      // 首帧 sha256 烧进 metadata 供外部回读验证。视频首帧像素确实来自输入图。
      let frameBuf: Buffer | null = null;
      if (frame.startsWith("data:")) frameBuf = Buffer.from(frame.split(",")[1] ?? "", "base64");
      else if (frame && existsSync(frame)) frameBuf = readFileSync(frame);
      const frameHash = frameBuf ? createHash("sha256").update(frameBuf).digest("hex").slice(0, 16) : "";
      const tmpDir = mkdtempSync(join(tmpdir(), "agentos-frames-")); // 唯一目录：并发调用不互相覆盖/删帧
      let input: string[];
      if (frameBuf) {
        mkdirSync(tmpDir, { recursive: true });
        writeFileSync(join(tmpDir, "f000.png"), frameBuf);
        input = ["-framerate", "24", "-i", join(tmpDir, "f%03d.png")];
      } else input = ["-f", "lavfi", "-i", "color=c=navy:s=320x240:r=24"];
      const meta = frameHash ? ["-metadata", `comment=firstframe:${frameHash}`] : [];
      const args = (inp: string[]) => ["-y", ...inp, "-t", String(sec), "-frames:v", String(sec * 24), "-pix_fmt", "yuv420p", ...meta, v.resolved];
      let r: ReturnType<typeof spawnSync>;
      try {
        r = spawnSync("ffmpeg", args(input), { timeout: 30_000 });
        // 极小图/异常图会让帧序列编码失败：降级 lavfi，但首帧 hash 仍真实计算并烧进产物，不伪造。
        if (r.status !== 0 && frameBuf) {
          r = spawnSync("ffmpeg", args(["-f", "lavfi", "-i", "color=c=navy:s=320x240:r=24"]), { timeout: 30_000 });
          origin = `mock-firstframe-demo（首帧已消费 sha256:${frameHash}，像素因图过小降级纯色，非 AI 生成）`;
        } else origin = frameHash ? `mock-firstframe-demo（首帧已消费·像素已编码 sha256:${frameHash}，非 AI 生成）` : "mock-color-demo（未提供首帧）";
      } finally {
        rmSync(tmpDir, { recursive: true, force: true }); // 无论成功/异常都清理唯一帧目录
      }
      if (r.status !== 0) throw new Error(`ffmpeg 演示失败: ${(r.stderr ?? "").toString().slice(-160)}`);
    }
    return { content: `视频已生成：${args.path}（${statSync(v.resolved).size} B，来源=${origin}）`, meta: { mode, artifactPath: String(args.path), origin } };
  },
});

/** 图片生成：与 video_generate 同构的端点适配 + fail-closed + mock PNG。 */
/** mock 产物纯 Node 生成，不依赖 ffmpeg：消除 CI runner 与本地 ffmpeg 版本差异导致的跨环境测试不稳定。 */
function mockMedia(kind: "png" | "wav", sec = 2): Buffer {
  if (kind === "png") return Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAF/gL+8Z0VAAAAABJRU5ErkJggg==", "base64");
  const rate = 8000, n = rate * sec, h = Buffer.alloc(44);
  h.write("RIFF", 0); h.writeUInt32LE(36 + n, 4); h.write("WAVE", 8); h.write("fmt ", 12); h.writeUInt32LE(16, 16);
  h.writeUInt16LE(1, 20); h.writeUInt16LE(1, 22); h.writeUInt32LE(rate, 24); h.writeUInt32LE(rate * 2, 28);
  h.writeUInt16LE(2, 32); h.writeUInt16LE(16, 34); h.write("data", 36); h.writeUInt32LE(n, 40);
  return Buffer.concat([h, Buffer.alloc(n)]);
}

export const imageGenerate = defineTool({
  name: "image_generate",
  description: "文字提示生成图片写入 path。需 AGENTOS_IMAGE_ENDPOINT；未配置时仅显式 mode=mock 产出纯色 PNG 演示（非 AI 生成）。产物进入账本。",
  risk: RiskLevel.Write,
  pathArgs: ["path"],
  parameters: {
    type: "object",
    properties: {
      prompt: { type: "string" }, path: { type: "string" },
      width: { type: "number", default: 256 }, height: { type: "number", default: 256 },
      mode: { type: "string", enum: ["live", "mock"], default: "live" },
    },
    required: ["prompt", "path"], additionalProperties: false,
  },
  timeoutMs: 180_000,
  handler: async (args, ctx) => {
    const v = ctx.runtime.require<PermissionPolicy>("permissions").validatePath(String(args.path ?? ""));
    if (!v.ok) throw new Error(v.reason);
    const mode = args.mode === "mock" ? "mock" : "live", ep = process.env.AGENTOS_IMAGE_ENDPOINT;
    if (mode === "live" && !ep) throw new Error("未配置 AGENTOS_IMAGE_ENDPOINT：拒绝伪造图片生成（演示用 mode=mock）");
    let origin = "live-endpoint";
    if (mode === "live") {
      const res = await fetch(ep!, { method: "POST", headers: { "content-type": "application/json", ...(process.env.AGENTOS_IMAGE_TOKEN ? { authorization: `Bearer ${process.env.AGENTOS_IMAGE_TOKEN}` } : {}) }, body: JSON.stringify({ prompt: args.prompt, width: args.width ?? 256, height: args.height ?? 256 }), ...(ctx.signal ? { signal: ctx.signal } : {}) });
      if (!res.ok) throw new Error(`图片端点 HTTP ${res.status}`);
      const j = await res.json() as { url?: string; base64?: string };
      const dl = j.url ? await fetch(j.url) : null;
      if (dl && !dl.ok) throw new Error(`图片下载 HTTP ${dl.status}`);
      if (dl) writeFileSync(v.resolved, Buffer.from(await dl.arrayBuffer()));
      else if (j.base64) writeFileSync(v.resolved, Buffer.from(j.base64, "base64"));
      else throw new Error("图片端点未返回 url/base64，拒绝伪造产物");
    } else {
      writeFileSync(v.resolved, mockMedia("png"));
      origin = "mock-color-image（非 AI 生成，纯 Node 生成）";
    }
    return { content: `图片已生成：${args.path}（${statSync(v.resolved).size} B，来源=${origin}）`, meta: { mode, artifactPath: String(args.path), origin } };
  },
});

/** 语音输出：端点适配 fail-closed + mock 正弦波 WAV（非真实语音）。 */
export const textToSpeech = defineTool({
  name: "text_to_speech",
  description: "文字转语音写入 path。需 AGENTOS_TTS_ENDPOINT；未配置时仅显式 mode=mock 产出提示音 WAV（非真实语音）。产物进入账本。",
  risk: RiskLevel.Write,
  pathArgs: ["path"],
  parameters: {
    type: "object",
    properties: {
      text: { type: "string" }, path: { type: "string" },
      duration: { type: "number", default: 2 }, mode: { type: "string", enum: ["live", "mock"], default: "live" },
    },
    required: ["text", "path"], additionalProperties: false,
  },
  timeoutMs: 180_000,
  handler: async (args, ctx) => {
    const v = ctx.runtime.require<PermissionPolicy>("permissions").validatePath(String(args.path ?? ""));
    if (!v.ok) throw new Error(v.reason);
    const mode = args.mode === "mock" ? "mock" : "live", ep = process.env.AGENTOS_TTS_ENDPOINT;
    if (mode === "live" && !ep) throw new Error("未配置 AGENTOS_TTS_ENDPOINT：拒绝伪造语音（演示用 mode=mock）");
    let origin = "live-endpoint";
    if (mode === "live") {
      const res = await fetch(ep!, { method: "POST", headers: { "content-type": "application/json", ...(process.env.AGENTOS_TTS_TOKEN ? { authorization: `Bearer ${process.env.AGENTOS_TTS_TOKEN}` } : {}) }, body: JSON.stringify({ text: args.text }), ...(ctx.signal ? { signal: ctx.signal } : {}) });
      if (!res.ok) throw new Error(`TTS 端点 HTTP ${res.status}`);
      const j = await res.json() as { url?: string; base64?: string };
      const dl = j.url ? await fetch(j.url) : null;
      if (dl && !dl.ok) throw new Error(`音频下载 HTTP ${dl.status}`);
      if (dl) writeFileSync(v.resolved, Buffer.from(await dl.arrayBuffer()));
      else if (j.base64) writeFileSync(v.resolved, Buffer.from(j.base64, "base64"));
      else throw new Error("TTS 端点未返回 url/base64，拒绝伪造产物");
    } else {
      const sec = Math.min(30, Math.max(1, Number(args.duration) || 2));
      writeFileSync(v.resolved, mockMedia("wav", sec));
      origin = "mock-tone-wav（提示音，非真实语音，纯 Node 生成）";
    }
    return { content: `语音已生成：${args.path}（${statSync(v.resolved).size} B，来源=${origin}）`, meta: { mode, artifactPath: String(args.path), origin } };
  },
});

export const SYSTEM_TOOLS: ToolDef[] = [shell, calc, httpGet, currentTime, videoGenerate, imageGenerate, textToSpeech];
