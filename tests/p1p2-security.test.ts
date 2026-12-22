/**
 * P1/P2 修复回归（2026-12-22 远端代码审查）。
 * 覆盖：P1-1 高危命令变体、P1-2 诊断 signal 取消、P1-5 已中止 signal、
 * P2-3 插件并发加载 collecting 不错配、P1-3 stdio 连接器 command 不存在不崩溃。
 */
import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Runtime } from "../src/kernel/runtime.ts";
import type { RuntimeConfig } from "../src/kernel/runtime.ts";
import type { PluginDefinition } from "../src/kernel/runtime.ts";
import { HookPoint } from "../src/kernel/hooks.ts";
import { HookAction } from "../src/kernel/hooks.ts";
import { EventType } from "../src/kernel/events.ts";
import { Guards } from "../src/governance/guards.ts";
import { PermissionPolicy } from "../src/governance/permissions.ts";
import { defineTool, RiskLevel } from "../src/tools/registry.ts";
import { runDiagnostics } from "../src/tools/diagnostics.ts";
import { StdioConnector } from "../src/tools/mcp.ts";

const ROOT = join(import.meta.dirname, "..");
const sh = defineTool({
  name: "shell", description: "", risk: RiskLevel.Write,
  parameters: { type: "object", properties: { command: { type: "string" } } },
  handler: () => "",
});

test("P1-1：高危命令多种写法均被拦截，普通删除放行", () => {
  const p = new PermissionPolicy({ level: "workspace-write", workspace: ROOT, allowedPaths: [ROOT] });
  for (const c of ["rm -rf /", "rm -f -r x", "rm --recursive --force x", "rm -fr x", "rm -r -f x"]) {
    assert.equal(p.check(sh, { command: c }).decision, "deny", `应拦截: ${c}`);
  }
  assert.equal(p.check(sh, { command: "rm file.txt" }).decision, "allow", "普通删除不应误伤");
});

test("P1-5：传入已中止的 signal 时 controller 立即 aborted", () => {
  const g = new Guards({ maxSteps: 100, maxTokens: 100000, maxSeconds: 60, loopDetectionThreshold: 3 });
  const ac = new AbortController();
  ac.abort(new Error("外部取消"));
  const { controller, cleanup } = g.controller(ac.signal);
  assert.equal(controller.signal.aborted, true, "已中止的外部 signal 必须级联");
  cleanup();
});

test("P1-2：诊断命令在外部取消时快速返回并标注已取消", async () => {
  const ac = new AbortController();
  ac.abort(new Error("cancel"));
  const tmp = mkdtempSync(join(tmpdir(), "diag-abort-"));
  try {
    const r = await runDiagnostics(tmp, { command: "sleep 30", timeoutMs: 10000, signal: ac.signal });
    assert.equal(r.ok, false);
    assert.equal(r.err, "已取消");
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
});

test("P2-3：并发 loadPlugin 的副作用归到各自插件，不互相错配", async () => {
  const rt = new Runtime({} as RuntimeConfig);
  const def = (name: string, value: number): PluginDefinition => ({
    name,
    async setup(r) {
      await new Promise((res) => setTimeout(res, 10)); // 制造交错窗口
      r.register(`${name}.value`, value);
      r.onHook(HookPoint.PreTool, () => ({ action: HookAction.Continue }));
      r.onEvent(EventType.ToolCall, () => undefined);
    },
  });
  const [a, b] = await Promise.all([
    rt.loadPlugin(def("plug-a", 1)),
    rt.loadPlugin(def("plug-b", 2)),
  ]);
  assert.equal(rt.require("plug-a.value"), 1);
  assert.equal(rt.require("plug-b.value"), 2);
  await a.unload();
  assert.equal(rt.get("plug-a.value"), undefined, "卸载 a 不应影响 b");
  assert.equal(rt.get("plug-b.value"), 2);
  await b.unload();
  assert.equal(rt.get("plug-b.value"), undefined);
});

test("P1-3：stdio 连接器 command 不存在时不抛未捕获错误，请求优雅失败", async () => {
  const connector = new StdioConnector({ name: "bad", command: "definitely-not-a-real-command-xyz" });
  try {
    const list = await connector.listTools();
    assert.deepEqual(list, [], "command 不存在应返回空或 reject，但不崩溃进程");
  } catch (e) {
    assert.ok(e instanceof Error, "以 Error 拒绝是可接受结果");
  } finally {
    connector.close();
  }
});
