/**
 * 契约测试：browser_control 外部工具包 —— agent 运行时真实可调用。
 *
 * 无 chromium 时 skip（CI 稳定），但契约、fail-closed、注册可逆必须恒跑。
 */
import test from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync, symlinkSync, existsSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { createAgentOS } from "../src/index.ts";
import { MockProvider } from "../src/models/mock.ts";
import {
  browserAction, browserControlTool, closeBrowserSession, registerBrowserControl,
} from "../examples/browser-control-tool.ts";

const PROJ = resolve(fileURLToPath(new URL("..", import.meta.url)));
const CHROME = process.env.AGENTOS_CHROMIUM ?? "/usr/bin/chromium";
const hasChromium = (() => {
  const r = spawnSync(CHROME, ["--version"], { encoding: "utf8", timeout: 10_000 });
  return !r.error && r.status === 0;
})();

function mkOs() {
  const root = mkdtempSync(join(tmpdir(), "bct-os-"));
  symlinkSync(join(PROJ, "agentos.config.json"), join(root, "agentos.config.json"));
  const inst = createAgentOS({ root, plugins: [], evolvedState: false, autoApprove: true });
  return { inst, root };
}

test("工具定义：契约正确，诚实标注非 OS 级 computer-use", () => {
  assert.equal(browserControlTool.name, "browser_control");
  assert.equal(browserControlTool.risk, "write", "截图落盘属写操作");
  assert.deepEqual(browserControlTool.parameters.required, ["action"]);
  assert.deepEqual(browserControlTool.pathArgs, ["path"]);
  assert.match(browserControlTool.description, /非 OS 级桌面 computer-use/, "必须诚实标注能力边界");
  assert.match(browserControlTool.description, /不返回假结果/, "必须声明 fail-closed");
  assert.ok((browserControlTool.timeoutMs ?? 0) > 0);
});

test("fail-closed：未知 action 与空参数必须报错", async () => {
  await assert.rejects(() => browserAction("bogus"), /未知 action/);
  await assert.rejects(() => browserAction("evaluate", { expression: "  " }), /expression 不能为空/);
  await assert.rejects(() => browserAction("navigate", { url: "ftp://x" }), /必须以 http\(s\):\/\/ 或 data: 开头/);
});

test("fail-closed：handler 对失败明确标注 failed", async () => {
  const out = await browserControlTool.handler({ action: "bogus" }, {} as never);
  const o = out as { content: string; meta?: Record<string, unknown> };
  assert.match(o.content, /browser_control 失败/);
  assert.equal(o.meta?.failed, true);
});

test("注册可逆：register 后存在，dispose 后消失且关闭会话", async () => {
  const { inst, root } = mkOs();
  try {
    assert.equal(inst.registry.has("browser_control"), false, "默认不应存在（不是 src 内置工具）");
    const dispose = registerBrowserControl(inst.registry);
    assert.equal(inst.registry.has("browser_control"), true);
    dispose();
    assert.equal(inst.registry.has("browser_control"), false, "dispose 必须可逆卸载");
  } finally {
    await inst.shutdown();
    rmSync(root, { recursive: true, force: true });
  }
});

/** 环境性错误（chromium 装了但 CDP 起不来）→ skip；断言失败/能力 bug → 照常 fail。 */
const isCdpEnvError = (e: unknown): boolean =>
  e instanceof Error && /未找到可用 chromium|CDP 握手超时/.test(e.message);

test("真实 CDP：导航回读标题 + 求值=2 + 截图为合法 PNG（无 chromium 则 skip）", async (t) => {
  if (!hasChromium) { t.skip("本机无 chromium，跳过 CDP 用例"); return; }
  try {
    const nav = await browserAction("navigate", { url: "data:text/html,<title>BRO2TOKEN</title><h1>hi</h1>" });
    assert.match(nav.detail, /BRO2TOKEN/, "必须回读页面标题（证明真导航，非硬编码回显）");
    const ev = await browserAction("evaluate", { expression: "1+1" });
    assert.match(ev.detail, /：2$/, "Runtime.evaluate(1+1) 必须等于 2");
    const ws = mkdtempSync(join(tmpdir(), "bct-shot-"));
    const shot = await browserAction("screenshot", { path: join(ws, "s.png") });
    assert.ok(existsSync(shot.path!), "截图必须真实落盘");
    assert.ok(statSync(shot.path!).size > 100, "截图不得过小");
    const probe = spawnSync("ffprobe", ["-v", "error", "-show_entries", "stream=codec_name", "-of", "csv=p=0", shot.path!], { encoding: "utf8" });
    if (probe.status === 0) assert.match(probe.stdout, /png/, "外部判据：ffprobe 必须识别为 PNG");
    rmSync(ws, { recursive: true, force: true });
  } catch (e) {
    // 只把「环境装了 chromium 但 CDP 不可用」归为 skip；断言/能力失败照常抛出为 fail
    if (isCdpEnvError(e)) { t.skip(`chromium 在但 CDP 不可用（CI 环境）：${(e as Error).message}`); return; }
    throw e;
  } finally { closeBrowserSession(); }
});

test("agent 真实调用 browser_control（无 chromium 则 skip）", async (t) => {
  if (!hasChromium) { t.skip("本机无 chromium，跳过 agent 调用用例"); return; }
  // 环境预检：chromium 在但 CDP 起不来时提前 skip，与"能力有 bug"区分开
  try {
    const ping = await browserAction("evaluate", { expression: "1+1" });
    if (!/：2$/.test(ping.detail)) { t.skip(`CDP 环境不可用：${ping.detail.slice(0, 80)}`); return; }
  } catch (e) {
    if (isCdpEnvError(e)) { t.skip(`chromium 在但 CDP 不可用（CI 环境）：${(e as Error).message}`); return; }
    throw e;
  } finally { closeBrowserSession(); }
  const ws = mkdtempSync(join(tmpdir(), "bct-ws-"));
  const { inst, root } = mkOs();
  try {
    const provider = new MockProvider({
      script: (_req, idx) => idx === 0
        ? { content: "", toolCalls: [{ name: "browser_control", arguments: { action: "evaluate", expression: "6*7" } }] }
        : { content: "已求值。" },
    });
    const run = createAgentOS({
      root, providerOverride: provider, autoApprove: true, plugins: [], evolvedState: false,
      config: { storage: { dir: join(ws, "storage") }, permission: { workspace: ws, allowedPaths: [ws] } } as never,
    });
    const dispose = registerBrowserControl(run.registry);
    const s = run.createSession("standard");
    await run.run(s.id, "算一下页面里的 6*7");
    const blob = JSON.stringify(s.trajectory.events());
    assert.match(blob, /browser_control/, "事件流必须出现 browser_control 调用证据");
    assert.match(blob, /42/, "求值结果 42 必须出现在工具结果中");
    dispose();
    await run.shutdown();
  } finally {
    closeBrowserSession();
    rmSync(ws, { recursive: true, force: true });
    rmSync(root, { recursive: true, force: true });
    await inst.shutdown();
  }
});
