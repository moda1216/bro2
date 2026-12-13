/**
 * bro2 · browser-control 零依赖可行性适配器（CDP / computer-use 地基）
 * ----------------------------------------------------------------
 * 动机：capability-manifest 把 browser-control 登记为 deferred，理由「无 CDP 驱动集成、
 * 无浏览器运行时」。本工具用外部可验证判据证伪这台机器上的前提：
 *   - chromium 在 PATH（/usr/bin/chromium）
 *   - Node 22 内置 WebSocket + fetch，无需 playwright/puppeteer（运行时依赖恒为 0）
 *   - CDP Runtime.evaluate 真实执行 JS 并返回可核对的值（非我方字符串自证）
 *
 * 它做四件可核对的事（不产生能力分数，不冒充 agent 运行时一等工具）：
 *  1) 环境自检：chromium --version 可执行 + 全局 WebSocket 可用；缺任一 → fail-closed。
 *  2) CDP 握手：随机端口起 headless chromium，轮询 /json/version 拿 Browser 版本，
 *     连 page target 的 WebSocket，Runtime.evaluate('1+1') 必须 == 2（外部判据）。
 *  3) 页面上下文真实性：Page.navigate 到带唯一 token 的 data URL，取 document.title
 *     必须回读该 token（证明浏览器真的导航并求值，不是硬编码回显）。
 *  4) 产物真实性：Page.captureScreenshot 得到 base64 PNG，校验 PNG 魔数 + 最小字节。
 *
 * 诚实边界：
 *  - 这是网页级自动化地基（导航 / 求值 / 截图），不是 OS 级桌面 computer-use
 *    （鼠标键盘坐标 / 跨应用） —— OSWorld 类任务仍需 GUI 运行时与隔离，仍未宣称覆盖。
 *  - 本适配器证明「零依赖 CDP 链路可行且可证伪」，不证明 bro2 已把 browser_control
 *    注册为一等工具；一等工具化受源码预算（当前仅余 2 行）约束，属后续独立改动。
 *  - 端口/进程清理在 finally 中完成；fail-closed 意味着失败即非零退出，不返回假绿。
 *
 * 运行：node --experimental-strip-types --no-warnings examples/browser-cdp.ts
 * 输出：data/evidence/browser-cdp.json（能力证据，structural，非分数）
 */
import { spawn, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { randomUUID } from "node:crypto";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const OUT = resolve(ROOT, "data/evidence/browser-cdp.json");
const CHROME = process.env.AGENTOS_CHROMIUM ?? "/usr/bin/chromium";
const line = (s = ""): void => process.stdout.write(s + "\n");
const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));

interface CDP {
  ws: WebSocket;
  browser: string;
  call(method: string, params?: Record<string, unknown>): Promise<Record<string, unknown>>;
}

async function connect(port: number): Promise<CDP> {
  const ver = await fetch(`http://127.0.0.1:${port}/json/version`);
  if (!ver.ok) throw new Error(`CDP /json/version HTTP ${ver.status}`);
  const v = await ver.json() as { Browser?: string };
  if (!v.Browser) throw new Error("CDP /json/version 未返回 Browser");
  const tabs = await (await fetch(`http://127.0.0.1:${port}/json`)).json() as Array<{ type: string; webSocketDebuggerUrl: string }>;
  const page = tabs.find((t) => t.type === "page");
  if (!page) throw new Error("CDP 无 page target");
  const ws = new WebSocket(page.webSocketDebuggerUrl);
  await new Promise<void>((res, rej) => { ws.onopen = () => res(); ws.onerror = () => rej(new Error("CDP WebSocket 打开失败")); setTimeout(() => rej(new Error("CDP WebSocket 超时")), 8000); });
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
      const t = setTimeout(() => { pending.delete(n); rej(new Error(`CDP ${method} 超时`)); }, 10000);
      pending.set(n, { res, rej, t });
      ws.send(JSON.stringify({ id: n, method, params }));
    });
  return { ws, call, browser: v.Browser };
}

async function main(): Promise<void> {
  // 1) 环境自检：fail-closed
  const ver = spawnSync(CHROME, ["--version"], { encoding: "utf8", timeout: 8000 });
  if (ver.status !== 0 || !/Chrome|Chromium/i.test(ver.stdout ?? "")) throw new Error(`未找到可执行 chromium（${CHROME}）：拒绝伪造浏览器控制`);
  if (typeof WebSocket !== "function") throw new Error("全局 WebSocket 不可用：需要 Node 22+，拒绝伪造 CDP");
  line(`环境自检：${(ver.stdout ?? "").trim()}；全局 WebSocket=可用`);

  // 2) 起 headless chromium（随机端口）
  const port = 20000 + Math.floor(Math.random() * 20000);
  const proc = spawn(CHROME, [
    "--headless=new", "--no-sandbox", "--disable-gpu", "--disable-dev-shm-usage",
    `--remote-debugging-port=${port}`, `about:blank`,
  ], { stdio: "ignore" });
  let cdp: CDP | undefined;
  try {
    for (let i = 0; i < 80; i++) {
      try { cdp = await connect(port); break; } catch { await sleep(100); }
    }
    if (!cdp) throw new Error("CDP 握手失败：80 次轮询未连上 /json/version");

    // 3) 外部判据：Runtime.evaluate(1+1) 必须等于 2
    const two = await cdp.call("Runtime.evaluate", { expression: "1+1", returnByValue: true });
    const twoVal = (two.result as { value?: unknown } | undefined)?.value;
    if (twoVal !== 2) throw new Error(`CDP 求值判据失败：1+1 != 2（得到 ${JSON.stringify(twoVal)}）`);
    line("CDP 外部判据：Runtime.evaluate('1+1') = 2 ✓");

    // 4) 页面上下文真实性：导航到带唯一 token 的 data URL，回读 title
    const token = "BROWSER-" + randomUUID().slice(0, 8);
    await cdp.call("Page.enable");
    await cdp.call("Page.navigate", { url: `data:text/html,<title>${token}</title><h1>hello</h1>` });
    await sleep(400);
    const title = await cdp.call("Runtime.evaluate", { expression: "document.title", returnByValue: true });
    const titleVal = (title.result as { value?: unknown } | undefined)?.value;
    if (titleVal !== token) throw new Error(`页面上下文判据失败：title 期望 ${token}，得到 ${JSON.stringify(titleVal)}`);
    line(`页面上下文判据：document.title = ${titleVal} ✓`);

    // 5) 产物真实性：截图 PNG 魔数 + 最小字节
    const shot = await cdp.call("Page.captureScreenshot", { format: "png" });
    const b64 = shot.data as string | undefined;
    if (!b64) throw new Error("截图未返回 data");
    const buf = Buffer.from(b64, "base64");
    const pngMagic = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
    if (buf.length < 100 || !buf.subarray(0, 8).equals(pngMagic)) throw new Error(`截图产物判据失败：非 PNG 或过小（${buf.length} B）`);
    line(`产物判据：截图 PNG ${buf.length} B，魔数正确 ✓`);

    const evidence = {
      at: new Date().toISOString(),
      status: "structural-feasibility-proven",
      browser: ver.stdout.trim(),
      checks: {
        chromiumPresent: true,
        globalWebSocket: true,
        cdpEvalEqualsTwo: true,
        pageContextTokenEcho: token,
        screenshotPngBytes: buf.length,
      },
      boundary: "网页级自动化地基（导航/求值/截图）；非 OS 级 computer-use；非 agent 一等工具；不产生能力分数",
    };
    mkdirSync(dirname(OUT), { recursive: true });
    writeFileSync(OUT, JSON.stringify(evidence, null, 2) + "\n");
    line(`\n✓ browser-control 零依赖 CDP 可行性已证伪原 deferred 理由；证据写入 ${OUT}`);
    line("诚实边界：" + evidence.boundary);
  } finally {
    try { cdp?.ws.close(); } catch { /* ignore */ }
    try { proc.kill("SIGKILL"); } catch { /* ignore */ }
  }
}

main().catch((e) => { line(`✗ fail-closed：${(e as Error).message}`); process.exitCode = 1; });
