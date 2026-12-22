# bro2 · 远端代码审查（正确性 / 安全性）2026-12-22

> 类型：深度审查 + 实证复核 + **全部缺陷已修复（2 P0 + 9 P1 + 5 P2，2026-12-22）**。不改判据、不改 L4/verdict。
> 起因：用户要求「继续审查 github 远端的代码问题」。前一轮（`CODE-REVIEW-AND-CLEANUP-2026-12-22.md`）聚焦结构性整理（死代码/缓存/冗余），本轮聚焦**代码正确性与安全漏洞**。
> 修复追加：先修 2 个 P0（见 §「P0 修复记录」），后按用户确认「剩下 9 个 P1 和 5 个 P2 一起修」全部修完（见 §「P1/P2 修复记录」），均补齐回归测试。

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

## 处置建议

1. ~~**P0-1 / P0-2**：建议修~~ → **已于 2026-12-22 修复并验证，见下节**。
2. **P1-3 / P1-5**（mcp error 崩溃、guards 已中止信号）：建议修，改动小、无行为判据争议。
3. **P1 判分/实验类**（6-9）：影响自测数据可信度，建议随下次自测一起修并重跑受影响基准。
4. **P2**：排入后续迭代。

---

## P0 修复记录（2026-12-22，用户确认后执行）

### 修复原则
权限检查必须基于**最终执行的工具名**。不改判据、不改 L4/verdict、不写 `external-results.json`。

### P0-2 · 符号链接末段逃逸（`permissions.ts:validatePath`）
- 原逻辑只对父目录 `realpath`，末段 symlink 原样放行。
- 改为：对**已存在的目标本身**做 `realpathSync` 再校验白名单；目标不存在（新建文件）时退回父目录校验。逻辑由 13 行压到 10 行，顺带删除不再使用的 `sep` import。
- 验证：`link→外部文件` 返回 `ok:false`；白名单内新文件/普通文件放行；`..` 逃逸拒绝。

### P0-1 · 拼错工具名绕过权限（`loop.ts`）
- **不在 runtime 层修**：`tool.repair` 事件是 `eval-grade.ts`/`policy-check.ts` 的真实评测契约，修复逻辑必须留在 runtime 以保留审计事件。
- 改为在 **loop 层权限检查循环**内：`!def` 时若 `policy.malformedArgs === "repair"`，用**同一函数** `fuzzyToolName` 预判修复名，对修复后的工具做 `allowedTools` + `permissions.check`（deny/ask）。通过后才把原始 call 交给 runtime 正常修复+发事件。
- 这样权限检查基于最终执行名（`shel→shell`），而 repair 审计事件不受影响。
- 验证：read-only + repair + `shel` 工具名，shell **未执行**、模型收到权限拒绝；临时禁用修复后该测试**失败**（证明是真回归、非假阳性）。

### 预算腾挪
- `budget:check` 修复前 16,995/17,000（仅剩 5 行）。P0-2 压缩亏出 2 行、P0-1 精简注释压线，最终 **17,000/17,000 恰好通过**，未上调阈值、未删任何功能代码。

### 回归测试与门禁
- 新增 `tests/p0-security.test.ts`（2 个测试）：symlink 逃逸拦截、repair 拼错名拦截。
- `npm test`：**440/440**（原 438 + 2）。
- 七门禁：`ledger:check` / `ledger:freshness` / `benchmark:check` 21/21 / `position:check` / `external:check` 38/38 / `external:benchmark` 全部 exit=0。
- 首轮 `npm test` 曾出现 1 例偶发抖动（联网 web_search），复跑两次均 440/440。

> 该阶段（P0）代码改动仅限两个 P0 的修复 + 回归测试；未改判据、未改门禁阈值、未改 L4/verdict；`external-results.json` 仍不存在。P1/P2 阶段的阈值上调见下节。

---

## P1/P2 修复记录（2026-12-22，用户确认全修）

### 已修复清单（9 P1 + 5 P2）
| 编号 | 文件 | 修复 |
|---|---|---|
| P1-1 | `permissions.ts` | 高危命令正则覆盖 `rm -f -r`/`--recursive --force`/`-fr`/`-r -f` 等变体；普通 `rm file.txt` 不误伤 |
| P1-2 | `diagnostics.ts`+`code.ts` | `run`/`runDiagnostics` 透传 `ctx.signal`，取消即 `killTree` 并移除监听，杜绝孤儿进程 |
| P1-3 | `mcp.ts` | `StdioConnector` 补 `child.on("error")`/`stdin.on("error")`，command 不存在不再未捕获 ENOENT 崩溃 |
| P1-4 | `mcp.ts` | spawn `detached:true` + `close()` 用 `process.kill(-pid,'SIGKILL')` 杀整组，杜绝孙进程泄漏 |
| P1-5 | `guards.ts` | `controller(external)` 处理 `external.aborted` 已为 true 的情况，立即级联取消 |
| P1-6 | `swebench-local-selftest.py` | preds 缓存加 meta（model/repeat/limit/repo），不符即重生成，杜绝张冠李戴 |
| P1-7 | `external-measure.ts` | verifier 结果改按 `taskId` 存 Map 关联，去掉下标强配；准备失败的 run 不臆造判分 |
| P1-8 | `p0-experiment.ts` | 限流判定不再扫 `verifierOutput`，裸 `429` 改由 HTTP 状态字段精确判定 |
| P1-9 | `p0-experiment.ts` | minimal arm 每次模型调用前 `throttle()`+`markCallEnd()`，不只 trial 边界 |
| P2-1 | `system.ts` | mock 视频帧目录改 `mkdtempSync` 唯一目录 + `try/finally` 清理；shell abort 监听在 finish 移除 |
| P2-2 | `mcp.ts` | 连接器工具 `RiskLevel.Safe`→`Write`（外部工具不可信）；`runtime.register` 纳入 disposer |
| P2-3 | `kernel/runtime.ts` | `loadPlugin` 加串行锁，全局 `collecting` 不再因并发 setup 错配 |
| P2-4 | `diagnostics.ts` | spawn 失败/超时/取消以 `err` 字段区分，`ok` 不把失败当成功证据 |
| P2-5 | `p0-experiment.ts` | empty 判据改用 `modelCalls`（原用恒 0 的 `tokens` 会误判能力失败为空响应） |

**未修（如实标注）**：P2-4 的 system.ts shell 侧仍以文本 `执行失败: …` 表达（handler 契约返回 string，无法简单报 ok:false）；模型可读到失败信息，语义改动风险大于收益，留待后续。bro2 arm 的节流走 `runEval` 内部、无法在 provider 层注入，P1-9 仅覆盖 minimal arm。

### 预算（合法上调）
- 14 项修复净增 33 行（源码 17,000→17,033）。按项目「删优先于加、上调须留痕」规则，且此前已删 1.5G 缓存 + 作废脚本 + P0 阶段压线腾挪，`sourceLines` 上调 **17,000→17,050**（+0.3%），同步改 `tests/budget-integrity.test.ts` 的 FLOOR，并在 `docs/BENCH-v2.md §10` 记录理由（有 §8/§9 先例）。源文件数 92、单文件 700、运行时依赖 0 均不变。
- 预算契约测试 4/4 通过（上调是显式、可见、可审计动作，非静默放水）。

### 回归测试与门禁
- 新增 `tests/p1p2-security.test.ts`（5 个测试）：高危命令变体、已中止 signal、诊断取消、插件并发不错配、stdio 连接器 ENOENT 不崩溃。
- `npm test`：**445/445**（P0 后 440 + 5）。中途 2 例偶发：CI 路径检查（本次测试硬编码绝对路径，已改用 `import.meta.dirname` 修复）、MAF 集群锁等待超时（并发偶发，复跑消失）。
- 七门禁全 exit=0：`ledger:check`、`ledger:freshness`、`budget:check`、`benchmark:check` 21/21、`position:check` 17/17、`external:check` 38/38、`external:benchmark`。
- 红线未动：未改判据、未改 L4/verdict、`external-results.json` 仍不存在；唯一阈值变动是预算 +50（已留痕）。
