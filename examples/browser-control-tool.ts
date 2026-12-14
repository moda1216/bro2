/**
 * bro2 · browser_control 外部工具包（agent 运行时真实可调用，非仅可行性适配器）
 * ----------------------------------------------------------------
 * 动机：examples/browser-cdp.ts 已用外部判据证伪「无 CDP 集成/无浏览器运行时」，
 * 但 agent 运行时仍没有浏览器工具。一等工具化受阻于源码预算（src 仅余 2 行），
 * 而 `AgentOS.registry` 对外暴露且 `register()` 返回 disposer，因此可在 src 预算
 * 之外提供**真正可被 agent 调用**的工具。
 *
 * 诚实边界（不画皮）：
 *  - 这是「预算外的一等可调用」，不是 src 内置工具（未进 ALL_BUILTIN_TOOLS）。
 *  - 网页级自动化（导航/求值/截图），**非** OS 级桌面 computer-use（鼠标键盘坐标/跨应用）。
 *  - 需要本机有 chromium；缺则 fail-closed，不返回假结果。
 *  - 截图落盘为真实文件并返回路径，便于接产物账本。
 *
 * 用法：
 *   const dispose = registerBrowserControl(os.registry);
 *   ... agent 调用 browser_control ...
 *   dispose();   // 同时关闭 chromium 会话
 */
import { spawn, spawnSync } from "node:child_process";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, isAbsolute, resolve } from "node:path";
import { RiskLevel } from "../src/tools/registry.ts";
import type { ToolDef, ToolRegistry } from "../src/tools/registry.ts";

const CHROME = process.env.AGENTOS_CHROMIUM ?? "/usr/bin/chromium";

interface CDP {
  ws: WebSocket;
  browser: string;
  call(method: string, params?: Record<string, unknown>): Promise<Record<string, unknown>>;
}

const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));

let session: { proc: ReturnType<typeof spawn>; cdp: CDP; port: number } | null = null;

async function connect(port: number): Promise<CDP> {
  const ver = await fetch(`http://127.0.0.1:${port}/json/version`);
  if (!ver.ok) throw new Error(`CDP /json/version HTTP ${ver.status}`);
  const v = await ver.json() as { Browser?: string };
  if (!v.Browser) throw new Error("CDP /json/version 未返回 Browser");
  const tabs = await (await fetch(`http://127.0.0.1:${port}/json`)).json() as Array<{ type: string; webSocketDebuggerUrl: string }>;
  const page = tabs.find((t) => t.type === "page");
  if (!page) throw new Error("CDP 无 page target");
  const ws = new WebSocket(page.webSocketDebuggerUrl);
  await new Promise<void>((res, rej) => {
    ws.onopen = () => res(); ws.onerror = () => rej(new Error("CDP WebSocket 打开失败"));
    setTimeout(() => rej(new Error("CDP WebSocket 超时")), 8000);
  });
  let id = 0;
  const pending = new Map<number, { res: (v: Record<string, unknown>) => void; rej: (e: Error) => void; t: ReturnType<typeof setTimeout> }>();
  ws.onmessage = (e) => {
    const m = JSON.parse(String(e.data)) as { id?: number; result?: Record<string, unknown>; error?: { message: string } };
    if (m.id === undefined) return;
    const p = pending.get(m.id);
    if (!p) return;
    pending.delete(m.id); clearTimeout(p.t);
    if (m.error) p.rej(new Error(m.error.message)); else p.res(m.result ?? {});
  };
  const call = (method: string, params: Record<string, unknown> = {}): Promise<Record<string, unknown>> =>
    new Promise((res, rej) => {
      const n = ++id;
      const t = setTimeout(() => { pending.delete(n); rej(new Error(`CDP ${method} 超时`)); }, 15_000);
      pending.set(n, { res, rej, t });
      ws.send(JSON.stringify({ id: n, method, params }));
    });
  return { ws, call, browser: v.Browser };
}

/** 懒启动 chromium + CDP 会话（进程内单例复用）。缺 chromium 即抛错。 */
async function ensureSession(): Promise<CDP> {
  if (session) return session.cdp;
  const probe = spawnSync(CHROME, ["--version"], { encoding: "utf8", timeout: 10_000 });
  if (probe.error || probe.status !== 0) {
    throw new Error(`未找到可用 chromium（${CHROME}）：${probe.error?.message ?? probe.stderr?.trim().slice(0, 120) ?? "不可执行"}`);
  }
  const port = 9400 + Math.floor(Math.random() * 400);
  const udd = mkdtempSync(join(tmpdir(), "bro2-cdp-"));
  const proc = spawn(CHROME, [
    "--headless=new", "--no-sandbox", "--disable-gpu", "--disable-dev-shm-usage",
    `--remote-debugging-port=${port}`, `--user-data-dir=${udd}`, "about:blank",
  ], { stdio: "ignore" });
  let cdp: CDP | undefined;
  for (let i = 0; i < 40; i++) {
    try { cdp = await connect(port); break; } catch { await sleep(250); }
  }
  if (!cdp) { proc.kill("SIGKILL"); throw new Error("CDP 握手超时：chromium 启动失败或端口被占"); }
  session = { proc, cdp, port };
  return cdp;
}

/** 关闭会话（dispose 时调用）。 */
export function closeBrowserSession(): void {
  if (!session) return;
  try { session.cdp.ws.close(); } catch { /* ignore */ }
  try { session.proc.kill("SIGKILL"); } catch { /* ignore */ }
  session = null;
}

export interface BrowserActionResult { action: string; detail: string; path?: string; bytes?: number }

export async function browserAction(
  action: string,
  args: { url?: string; expression?: string; path?: string } = {},
): Promise<BrowserActionResult> {
  // 参数校验必须在启动浏览器之前：参数错误不依赖运行环境（无 chromium 时也该报参数错）
  const url = String(args.url ?? "").trim();
  const expr = String(args.expression ?? "").trim();
  if (action === "navigate" && !/^https?:\/\/|^data:/.test(url)) throw new Error("url 必须以 http(s):// 或 data: 开头");
  if (action === "evaluate" && !expr) throw new Error("expression 不能为空");
  if (!["navigate", "evaluate", "screenshot", "close"].includes(action)) {
    throw new Error(`未知 action: ${action}（支持 navigate|evaluate|screenshot|close）`);
  }
  if (action === "close") { closeBrowserSession(); return { action, detail: "浏览器会话已关闭" }; }

  const cdp = await ensureSession();
  if (action === "navigate") {
    await cdp.call("Page.enable");
    await cdp.call("Page.navigate", { url });
    await sleep(500);
    const t = await cdp.call("Runtime.evaluate", { expression: "document.title", returnByValue: true });
    const title = String((t.result as { value?: unknown } | undefined)?.value ?? "");
    return { action, detail: `已导航到 ${url}，页面标题「${title}」` };
  }
  if (action === "evaluate") {
    const r = await cdp.call("Runtime.evaluate", { expression: expr, returnByValue: true });
    const res = r.result as { value?: unknown; description?: string } | undefined;
    if (res?.description && res.value === undefined) throw new Error(`求值失败：${res.description}`);
    return { action, detail: `求值结果：${JSON.stringify(res?.value ?? null)}` };
  }
  if (action === "screenshot") {
    const shot = await cdp.call("Page.captureScreenshot", { format: "png" });
    const b64 = shot.data as string | undefined;
    if (!b64) throw new Error("截图未返回 data");
    const buf = Buffer.from(b64, "base64");
    const magic = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
    if (buf.length < 100 || !buf.subarray(0, 8).equals(magic)) throw new Error(`截图产物非法（${buf.length} B，非 PNG）`);
    const p = String(args.path ?? "").trim();
    const abs = p ? (isAbsolute(p) ? p : resolve(process.cwd(), p)) : join(tmpdir(), `bro2-shot-${Date.now()}.png`);
    writeFileSync(abs, buf);
    return { action, detail: `截图已保存到 ${abs}`, path: abs, bytes: buf.length };
  }
  throw new Error(`未知 action: ${action}`); // 不可达：上方已校验
}

export const browserControlTool: ToolDef<{
  action: string; url?: string; expression?: string; path?: string;
}> = {
  name: "browser_control",
  description:
    "驱动本机 headless chromium 做网页级自动化：navigate（导航并回读标题）、"
    + "evaluate（执行 JS 并返回可核对的值）、screenshot（截图落盘为 PNG）、close（关闭会话）。"
    + "缺 chromium 或 CDP 握手失败即报错，不返回假结果。非 OS 级桌面 computer-use。",
  risk: RiskLevel.Write,
  pathArgs: ["path"],
  parameters: {
    type: "object",
    properties: {
      action: { type: "string", description: "navigate | evaluate | screenshot | close" },
      url: { type: "string", description: "navigate 时的目标地址（http(s):// 或 data:）" },
      expression: { type: "string", description: "evaluate 时的 JS 表达式" },
      path: { type: "string", description: "screenshot 时的保存路径，缺省写临时目录" },
    },
    required: ["action"],
    additionalProperties: false,
  },
  timeoutMs: 60_000,
  handler: async (args) => {
    try {
      const r = await browserAction(String(args.action ?? ""), args);
      return { content: r.detail, meta: { ...r, browser: session?.cdp.browser } };
    } catch (err) {
      return { content: `browser_control 失败：${err instanceof Error ? err.message : String(err)}`, meta: { failed: true } };
    }
  },
};

export function registerBrowserControl(registry: ToolRegistry): () => void {
  const dispose = registry.register(browserControlTool);
  return () => { dispose(); closeBrowserSession(); };
}
