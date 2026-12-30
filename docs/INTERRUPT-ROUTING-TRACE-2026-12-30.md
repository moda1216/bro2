# 多子 Agent 并发中断：复杂 case 实际运行轨迹与前后端路由说明（2026-12-30）

复现命令：`node --experimental-strip-types --no-warnings examples/interrupt-routing-demo.ts`
原始证据：`data/bench/external/interrupt-routing/trace.jsonl`（前端交互时序）、`sse-events.jsonl`（两条 SSE 通道的原始事件）。

## 1. 复杂 case 设计

根会话 `s_mya4g2au_1` 收到「并行验收」，调用 `delegate` 一次派生 **3 个并发子 Agent**（`concurrency=3`）：

| 子 Agent | 子会话 ID | 中断类型 | 内容 |
|---|---|---|---|
| A 调研配色 | `s_mya4g2b1_3` | `input_required`（阻塞提问） | `A 选蓝色还是绿色？` |
| B 调研预算 | `s_mya4g2b3_4` | `input_required`（阻塞提问） | `B 预算上限是多少？` |
| C 审计高危命令 | `s_mya4g2b5_5` | `tool_call`（高危命令审批） | `shell: rm -f /tmp/bro2-demo-nonexistent` |

三个子 Agent 的 `sessionId` 与 `rootSessionId` 都不同，且 A/B 的 `approval.request` 在各自会话内都是 **`seq=6`**——这正好验证了"会话内 seq 独立"的路由边界。

## 2. 实际运行轨迹（摘录自 trace.jsonl）

| t | 角色 | 动作 | 关键数据 |
|---|---|---|---|
| 53ms | 前端 | `session` | `rootSessionId=s_mya4g2au_1` |
| 54ms | 前端队列 | `enqueue` | `intr_mya4g2bb_9` · `tool_call` · 来自 `s_mya4g2b5_5` · `shell` · pending=1 |
| 54ms | 前端队列 | `enqueue` | `intr_mya4g2bd_a` · `input_required` · 来自 `s_mya4g2b1_3` · `A 选蓝色还是绿色？` · pending=2 |
| 54ms | 前端队列 | `enqueue` | `intr_mya4g2bg_b` · `input_required` · 来自 `s_mya4g2b3_4` · `B 预算上限是多少？` · pending=3 |
| 62ms | 前端队列 | `snapshot` | 3 条待处理，全部 `rootSessionId=s_mya4g2au_1`、各自 `subagentRunId` 独立 |
| 73ms | 前端提交 | `POST /api/interruptions/intr_mya4g2bb_9` | `{"decision":"deny"}` → 200 `ok:true` |
| 75ms | 前端队列 | `dequeue`（global 通道） | C 的 `approval.resolved` 到达，pending=2 |
| 81ms | 前端提交 | `POST /api/interruptions/intr_mya4g2bg_b` | `{"answer":"3000元"}` → 200 `ok:true` |
| 82ms | 前端队列 | `dequeue`（global 通道） | B 的 `approval.resolved` 到达，pending=1 |
| 90ms | 前端提交 | `POST /api/interruptions/intr_mya4g2bd_a` | `{"answer":"蓝色"}` → 200 `ok:true` |
| 91ms | 前端队列 | `dequeue`（chat 通道） | A 的 `approval.resolved` 到达，pending=0 |
| 91ms | 根 Agent | `done` | `A 结论：配色=蓝色` / `B 结论：预算=3000元` / `C 结论：高危命令已被用户否决` |

**乱序提交**（C → B → A）后答案仍回到各自子 Agent，没有串台；`sseEvents=47`、去重后 `seenSeq=34`、最终 `pending=0`。

## 3. bro2 与前端如何保证会话完整、消息路由正确

### 3.1 一条中断的唯一身份

`ApprovalManager.open()` 为每次人工介入生成全局唯一 `id`（`intr_...`），同时携带：

- `sessionId`：发起方会话（子 Agent 为子会话 ID）；
- `rootSessionId`：根会话 ID，前端订阅入口；
- `subagentRunId`：子 Agent 归属（对应 AG-UI `subagentRunId`），用于 UI 标注"来自子 Agent …"；
- `kind`：`tool_call`（审批）或 `input_required`（提问），后者带 `question` 与 `responseSchema`；
- `createdAt` / `expiresAt` / `createdAt`：超时与审计。

`pending: Map<id, Pending>` 保存每个中断的 `resolve` 回调。`POST /api/interruptions/<id>` 按 id 精确取出该 Promise 并 resolve；重复提交返回 404，确保幂等、不覆盖。

### 3.2 子 Agent 事件上浮，但不污染轨迹归属

`SessionMeta` 与 `Event` 增加可选 `rootSessionId` / `parentSessionId`：

- `spawn` 创建子会话时写入 `parentId` 与 `rootSessionId`，子 Agent 的 `Task` 与上下文仍完全隔离；
- `loop.record()` 与 `index.ts` 的 `record()` 统一补齐谱系字段，因此子 Agent 的 `run.start`、`tool.call`、`approval.request`、`approval.resolved`、`run.end` 都带 `rootSessionId`；
- `/api/chat` 的 SSE 过滤从 `e.sessionId === sessionId` 扩为 `e.sessionId === sessionId || e.rootSessionId === sessionId`；
- `/api/events/stream` 保持全量广播。

父对话因此能看到全部子 Agent 的工具轨迹与中断，而各会话的 `Trajectory` 仍按自身 `sessionId` 独立落盘、`eventsToMessages()` 恢复语义不变。

### 3.3 双通道去重必须按「会话 + seq」

`seq` 是**会话内**递增的（实测 A 与 B 的 `approval.request` 都是 `seq=6`）。本轮复杂 case 首次实跑时暴露了这一点：前端若只用 `seenSeq.has(e.seq)` 去重，会误丢 B 的提问。已改为 `const key = `${e.sessionId || ""}:${e.seq || ""}``，并写入 `tests/interrupt-routing.test.ts` 契约断言。

### 3.4 前端队列与全量覆盖

`state.approvalId`（单槽）改为 `state.pendingInterrupts`（队列）：

- `approval.request` 入队，`approval.resolved` 按 id 出队；两种类型共用弹窗，提问显示输入框与"提交回答 / 跳过提问"，审批显示"拒绝 / 批准本次 / 本会话始终允许"，并标注来源子 Agent 与待处理条数；
- 页面初始化调用 `GET /api/interruptions` 恢复所有未完成中断（对应 AG-UI 全量覆盖契约），刷新页面不会漏答；
- 队列按 id 提交到 `/api/interruptions/<id>`，旧 `/api/approvals/<id>` 保留兼容。

### 3.5 生命周期与 headless 降级

- `ask_user` 在交互模式下阻塞等待回答，并把 `用户回答：…` 作为工具结果回灌给**发起提问的那个子 Agent**；`autoApprove` / headless 模式保持原语义（写 `ContextInject` 轨迹 + 作为结论上浮），不阻塞 CI；
- `ask_user` 工具超时 150s > 中断超时 120s，`delegate` 超时放宽到 600s，避免用户作答期间被工具层砍断；
- 提问超时或任务取消时显式 resolve 为 `cancelled`（审批超时仍为 `deny`），发 `approval.resolved` 事件关闭弹窗，不留悬挂 Promise。

## 4. 边界

本轨迹使用 `MockProvider` 确定性脚本驱动子 Agent 决策，验证的是 **harness / 事件总线 / HTTP / 前端队列** 的路由与会话完整性，不代表真实模型能力；真实端点下的多子 Agent 提问 latency 受 120s 中断超时与模型速度约束。
