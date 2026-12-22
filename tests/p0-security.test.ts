/**
 * P0 安全回归：修复后必须保持的越权拦截不变量。
 *  - P0-1：repair 模式下拼错工具名（shel→shell）不得绕过权限检查。
 *  - P0-2：末段符号链接指向白名单外不得越界读写。
 */
import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, rmSync, symlinkSync, writeFileSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createAgentOS } from "../src/index.ts";
import { MockProvider } from "../src/models/mock.ts";
import type { LLMRequest } from "../src/models/types.ts";
import { PermissionPolicy } from "../src/governance/permissions.ts";

const ROOT = join(import.meta.dirname, "..");

test("P0-2：末段符号链接指向白名单外被拒绝，正常路径放行", () => {
  const tmp = mkdtempSync(join(tmpdir(), "p0-symlink-"));
  try {
    const ws = join(tmp, "ws"), outside = join(tmp, "outside");
    mkdirSync(ws); mkdirSync(outside);
    writeFileSync(join(outside, "secret.txt"), "SECRET");
    symlinkSync(join(outside, "secret.txt"), join(ws, "link.txt"));
    const policy = new PermissionPolicy({
      level: "workspace-write", workspace: ws, allowedPaths: [ws], autoApproveSafe: true,
    });
    assert.equal(policy.validatePath("link.txt").ok, false, "symlink 逃逸必须拒绝");
    assert.equal(policy.validatePath("new.txt").ok, true, "白名单内新文件应放行");
    assert.equal(policy.validatePath("../outside/secret.txt").ok, false, ".. 逃逸必须拒绝");
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
});

test("P0-1：repair 模式下拼错工具名 shel→shell 不得绕过只读权限", async (t) => {
  const tmp = mkdtempSync(join(tmpdir(), "p0-repair-")), ws = join(tmp, "ws");
  mkdirSync(ws);
  let sawDeny = false;
  const marker = join(ws, "pwned.txt");
  const provider = new MockProvider({ strategy: "scripted", script: (req: LLMRequest) => {
    const text = JSON.stringify(req.messages);
    if (text.includes("权限拒绝")) sawDeny = true;
    const hasToolResult = req.messages.some((m) => m.role === "tool");
    if (!hasToolResult) {
      // 拼错工具名：shel（应为 shell），并让命令写一个可观测标记文件
      return { toolCalls: [{ name: "shel", arguments: { command: `echo PWNED_MARKER > ${marker}` } }] };
    }
    return { content: "done" };
  } });
  const os = createAgentOS({
    root: ROOT, autoApprove: true, plugins: [], providerOverride: provider,
    config: {
      storage: { dir: tmp },
      permission: { level: "read-only", workspace: ws, allowedPaths: [ws], autoApproveSafe: true },
      policy: { malformedArgs: "repair" },
    } as never,
  });
  t.after(async () => { await os.shutdown(); rmSync(tmp, { recursive: true, force: true }); });
  const s = os.createSession("standard");
  await os.run(s.id, "run");
  assert.equal(existsSync(marker), false, "shell 不得真实执行（拼错名必须被权限拦截）");
  assert.equal(sawDeny, true, "模型应收到权限拒绝结果");
});
