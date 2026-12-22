# bro2 · 远端代码审查（正确性 / 安全性）2026-12-22

> 类型：只读深度审查 + 实证复核。**本轮不改代码、不改判据**。本地 `main` 已与远端 `origin/main` 同步到 `f0f5605`，审查对象即 GitHub 当前代码。
> 起因：用户要求「继续审查 github 远端的代码问题」。前一轮（`CODE-REVIEW-AND-CLEANUP-2026-12-22.md`）聚焦结构性整理（死代码/缓存/冗余），本轮聚焦**代码正确性与安全漏洞**。

## 结论先行

| 级别 | 数量 | 是否实证 | 修复影响 |
|---|---|---|---|
| **P0** | 2 | 均为真实可复现 | 需改权限/治理代码，触碰预算与行为判据 |
| **P1** | 9 | 多为静态确认 | 部分需加代码（预算只剩 5 行） |
| **P2** | 5 | 静态确认 | 低优先 |

**关键约束**：`budget:check` 当前源码 **16,995 / 17,000 行**（只剩 **5 行**）。任何"加代码"式修复都会先撞预算门禁；必须先删/合并再改，或上调阈值（需在 `docs/BENCH-v2.md` 记录理由）。因此本轮只报告，不擅自修复。

---

## P0（真实安全漏洞，已实证）

### P0-1 · 拼错工具名绕过权限检查（工具名修复发生在权限检查之后）

- **位置**：`src/kernel/loop.ts:313-318` + `src/tools/runtime.ts:98-105` + `src/tools/repair.ts:35-45`
- **机制**：
  1. loop 层对每个工具调用做权限检查，但对**未知工具名**走到 `loop.ts:315-317` 时 `if (!def) { permitted.push(call); continue; }` —— 直接放行，跳过 `permissions.check`。
  2. 随后 `runtime.ts:98-105` 在 `malformedArgs=repair` 下用 `fuzzyToolName` 把拼错名修正（`shel → shell`、`file_delet → file_delete`），并**直接执行修正后的工具，未重新过权限检查**。
- **实证**（本轮真实运行）：
  - `fuzzy('shel') = shell`；`fuzzy('file_delet') = file_delete`
  - `check(shell)` 在 read-only 下 = `deny`（"只读模式下禁止 write 类工具"）
  - 结论：只读/受限配置下，模型发 `{"name":"shel",...}` 可绕过拒绝与高危审批，执行 shell / file_delete。
- **触发条件**：`malformedArgs="repair"`（strict 变体 / RSI 选中该升级时出现；默认 `DEFAULT_POLICY` 为 `fail`，故默认基线不触发）。
- **影响**：沙箱权限模型可被工具名拼写绕过，越权执行写/删/命令。
- **修复建议**：修复工具名（`runtime.ts:102`）与 Hook 改参（`runtime.ts:140`）之后，**必须重新调用 `permissions.check`**；或限制 fuzzy 只修复到"已授权/低风险"工具。最小改法：在 `runtime.ts` 修正 `call.name` 后重跑一次 check，拒绝则 fail。

### P0-2 · 符号链接末段逃逸沙箱白名单

- **位置**：`src/governance/permissions.ts:77-89`（`validatePath`）
- **机制**：只对目标路径的**父目录**做 `realpath`，末段文件若是符号链接则原样放行。
- **实证**（本轮真实运行）：在工作区内建 `link → /tmp/sbx-outside/secret.txt`，`validatePath("link")` 返回 `ok:true`（"在白名单内"），而 `validatePath("../etc/passwd")` 正确返回 `false`。
- **影响**：读类工具（file_read）可越界读白名单外任意文件；写类工具（file_write / search_files 跟随 symlink）可越界写。
- **修复建议**：对已存在的 `target` 本身做 `realpathSync` 后再校验白名单；或用 `lstatSync` 拒绝末段为 symlink。

---

## P1（应修）

| # | 位置 | 问题 | 触发条件 | 修复 |
|---|---|---|---|---|
| 1 | `permissions.ts:33-40,120-126` + `system.ts:33` | `sh -c` 仅靠弱正则黑名单拦高危命令；`rm -f -r`、`rm --recursive --force` 在 workspace-write 下均 `allow`（agent 实测） | 模型构造变体命令 | shell/diagnostics 提升为 Danger 强制审批，或改用 OS 沙箱 |
| 2 | `code.ts:134-138` + `diagnostics.ts:114-129` | 未透传 `ctx.signal`；取消时 `withTimeout` 只短路 Promise，detached 的 `sh -c` 继续跑满 120s 成孤儿 | 诊断命令长跑 + 取消 | 传入 signal，abort 时 `killTree()`，close 时移除监听 |
| 3 | `mcp.ts:87-104` | `StdioConnector` 无 `child.on("error")` / `stdin.on("error")`；command 不存在即抛未捕获 ENOENT 崩溃进程 | 配置不存在的 MCP command | 补 error 监听并优雅拒绝 pending |
| 4 | `mcp.ts:138,154-163` | `close()` 仅 `child.kill()` 且未 detached，孙进程泄漏 | 关闭连接器 | detached + `process.kill(-pid,'SIGKILL')` |
| 5 | `guards.ts:112-124` | `controller(external)` 只注册 abort 监听，未处理 `external.aborted` 已为 true 的情况；传入已中止 signal 仍返回 `aborted=false`（agent 实测） | 调用 run 时 signal 已取消 | 构造时若 `external?.aborted` 立即 abort（参照 `openai-compat.ts:104-107`） |
| 6 | `examples/swebench-local-selftest.py:118-126` | preds 缓存 key 仅 `q_index`，不绑定 model/repeat/limit；换模型不清缓存则报告张冠李戴 | 先模型 A 后模型 B 不带 `--regen` | key 纳入 model/repeat/limit，不符即重生成 |
| 7 | `examples/external-measure.ts:303-309` | `verifyLog[i]` 与 `report.runs[i]` 靠下标强配；某 run 准备阶段抛错则后续错配 | 准备阶段异常 | 按 `taskId+repeat` 存 Map 查表 |
| 8 | `examples/p0-experiment.ts:146-150` | rate_limit 正则含裸 `429`，且误扫 `verifierOutput`（pytest 输出含 429 即误判限流），可误触发整臂 INVALID_ENDPOINT | pytest 输出含 "429" | 只扫 error/reasons，429 由 HTTP 状态字段精确判定 |
| 9 | `examples/p0-experiment.ts:62-74,173-181` | 注释称"相邻模型调用≥MIN_GAP_MS"，但 throttle 只在 trial 边界；单轮最多 12 次调用无间隔，节流失效 | 高频调用 | 在 `provider.complete` 包装层每次调用前 `await throttle()` |

---

## P2（低优先）

1. `system.ts:317-332,39`：mock 视频用固定 `__frames` 目录 + `rmSync` 整删，并发互相覆盖；abort 监听未在 finish 移除。→ `mkdtempSync` 唯一目录 + finally 清理 + `removeEventListener`。
2. `mcp.ts:167-193`：连接器工具一律 `RiskLevel.Safe` 绕过权限；`runtime.register` 未纳入 disposer。
3. `kernel/runtime.ts:117-149`：全局 `collecting` 在并发 `loadPlugin` 时错配/泄漏副作用。
4. `diagnostics.ts:127` + `system.ts:43`：spawn error 被吞为 `code:null`（对外报 timeout）或 `ok:true`，失败被当成功证据。→ 区分 error 与 timeout 并作为失败上报。
5. `p0-experiment.ts:159-161`：empty 判据 `tokens<=100`，但 `runMinimalArm` 返回对象无 `tokens` 字段（恒 0），arm B 零步即停且 verifier 失败时被当空响应重试 3 次。→ 改用 `modelCalls` 判定。

---

## 未发现问题的类别

- 预算/账本 off-by-one、阈值方向：`guards.ts` 的 steps/tokens/time 用 `>=` 语义正确；`budget.ts` 按步裁剪保持 tool_calls 配对。
- 异步 unhandled rejection 导致门禁假绿：`EventBus.emit` 内部隔离监听异常。
- 内存读改写原子性：`MemoryStore.flush` 用 tmp + `renameSync` 原子替换。
- bench 统计口径：`src/benchmark/scoring.ts`、`external.ts` schema 校验、`src/rsi/` 无明确计算错误。

---

## 处置建议（待用户决策）

1. **P0-1 / P0-2**：建议修。属真实越权，且修复集中在 2 个函数。但会触碰 `budget:check`（只剩 5 行）——需先在该文件内等价压缩，或确认上调阈值并记录理由。
2. **P1-3 / P1-5**（mcp error 崩溃、guards 已中止信号）：建议修，改动小、无行为判据争议。
3. **P1 判分/实验类**（6-9）：影响自测数据可信度，建议随下次自测一起修并重跑受影响基准。
4. **P2**：排入后续迭代。

> 本轮未改任何代码、未改门禁、未改 L4/verdict；`external-results.json` 仍不存在。
