/**
 * 进程树清理回归测试：shell tool 取消/超时必须杀掉整棵进程组（含孙进程），
 * 杜绝模型生成的无界脚本变孤儿常驻（P0-b 实测卡 17 分钟的 bug）。
 */
import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, existsSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { shell } from "../src/tools/builtins/system.ts";

function makeCtx(signal?: AbortSignal, cwd = ".") {
  return {
    runtime: {
      require: () => ({ validatePath: (p: string) => ({ ok: true, resolved: p === "." ? cwd : p }) }),
    },
    ...(signal ? { signal } : {}),
  } as never;
}
function alive(pid: number): boolean {
  try { process.kill(pid, 0); return true; } catch { return false; }
}
async function waitFor(fn: () => boolean, ms = 2000): Promise<boolean> {
  const end = Date.now() + ms;
  while (Date.now() < end) { if (fn()) return true; await new Promise((r) => setTimeout(r, 40)); }
  return false;
}

test("shell tool：正常命令仍返回 stdout（进程组重构未破坏基本功能）", async () => {
  const out = await shell.handler({ command: "echo hello-tree" }, makeCtx());
  assert.match(String(out), /退出码: 0/);
  assert.match(String(out), /hello-tree/);
});

test("shell tool：取消时杀掉整棵进程组，孙进程不残留", async () => {
  const dir = mkdtempSync(join(tmpdir(), "bro2-tree-"));
  const pidfile = join(dir, "child.pid");
  const controller = new AbortController();
  try {
    // 派生 sleep 孙进程，把它的 PID 写文件；sh 用 wait 挂起。两者同属 detached 进程组。
    const pending = shell.handler(
      { command: `sleep 300 & echo $! > ${pidfile}; wait` },
      makeCtx(controller.signal, dir),
    ) as Promise<string>;
    // 全量并发时文件可能先创建后写入，必须等读到有效且存活的 PID，避免竞态。
    assert.ok(await waitFor(() => {
      if (!existsSync(pidfile)) return false;
      const t = readFileSync(pidfile, "utf8").trim();
      return /^\d+$/.test(t) && alive(Number(t));
    }), "孙进程 PID 应写入且存活");
    const childPid = Number(readFileSync(pidfile, "utf8").trim());

    controller.abort();
    const result = await pending;
    assert.match(result, /已取消/);
    assert.ok(await waitFor(() => !alive(childPid)), "取消后孙进程必须被杀（不能变孤儿常驻）");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
