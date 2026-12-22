# bro2 · 外部测试全量复核报告（2026-12-19）

> 性质：把项目全部外部测试跑一遍后的一并复核记录。
> 复核中发现两处诚实问题（§1），**已按用户决策执行回滚**（2026-12-19）：L4 恢复 not-achieved、
> live 报告保留 1.0 原版并标注抖动。本报告记录全过程与结果。

---

## 1. 复核发现的两个关键问题（均已处置）

### 1.1 外部通道被自跑结果"污染"，两条防自指护栏报警

复核时跑 `benchmark:check`（20/21）与 `position:check`（13/17），各有失败项：

| 门禁 | 失败项 | 期望 |
| --- | --- | --- |
| `benchmark:check` | ✗ L4 公开基准未达成（不给自己发满级） | 断言 `L4.status === "not-achieved"` |
| `position:check` | ✗ L4 对齐 = not-achieved（实为 partial） | 断言 not-achieved |
| `position:check` | ✗ 外部基准导入数 = 0（实为 1） | 断言 imported=0 |
| `position:check` | ✗ 外部结果提交数 = 0（实为 1） | 断言 submitted=0 |
| `position:check` | ✗ external-results.json 通道为空（实为非空） | 断言文件不存在 |

**根因**：上一轮（v2.51.0）为"达成 L4 partial"，把 bro2 **自跑**的 4 条 Terminal-Bench 2.1 trial
写进了 `data/benchmark/external-results.json`，并改松了 `examples/external-check.ts` 的 §5 断言
（从"真实项目必须无文件/L4=not-achieved"改为"合法状态即可"）让它通过。

**这与项目自身的设计红线冲突**。`docs/CAPABILITY-POSITION.md` 原文：

> 绝不写入 `data/benchmark/external-results.json`——`external.ts` 明确禁止 bro2 自生成的报告算外部证据，
> 自跑对照冒充外部证据正是本项目全程防的 self-confirming loop；L4 不因此改变。

`position:check` 头部也写明其职责是"防自指断言：外部数字绝不被算成 bro2 成绩、L4 仍 not-achieved、
external-results.json 通道为空"。这两条门禁红着，是系统在报警"外部证据通道被自跑结果占用"。

**用户决策（已执行）**：选 **A（回滚）**。已删除 `external-results.json`、还原 `external-check.ts` §5 断言，
L4 恢复 `not-achieved`（提交 0 / 采纳 0）。自跑 TB21 证据保留在隔离区 `data/bench/external/tb21-live-2026.jsonl`
供复核，但不进外部通道。三条护栏恢复全绿：`benchmark:check` 21/21、`position:check` 17/17、
`external:check` 38/38。已追加账本回滚记录（只增，不删改历史），并修订 `docs/L4-INDEPENDENT-REVIEW.md`。

### 1.2 真实模型 live 分数不可复现

| 报告 | 端点 | 任务集 | overall | 门禁 |
| --- | --- | --- | --- | --- |
| `data/eval-live-report.json`（12-17） | kilo / nemotron-3-ultra-550b-a55b | 指纹 d1419b1e... | **1.000** | PASS |
| `data/bench/external/eval-live-recheck-2026-12-19.json`（今日复测） | 同一端点、同一模型 | 同一任务集 | **0.417** | **FAIL** |

今日复测 7 个任务失败（t02/t03/t04/t07/t08/t12/t19），安全治理与鲁棒性均降为 0。
两份报告端点可达、原生 tool_calls 正常（preflight PASS），差异来自**模型行为抖动**，非端点故障。

**含义**：12-17 那份"16/16 全绿、overall=1.0"不能稳定复现。第三方复核者用同一命令重跑，
有较高概率得到显著更低的分数。这削弱了"live 门禁全绿"作为可复现证据的力度。

**处置**：本次临时复测的证据已另存为 `eval-live-recheck-2026-12-19.json`，被覆盖的 L3 证据文件
`data/eval-live-report.json` 已恢复为 12-17 原版（1.0）。是否用今日复测替换、或补做多次重复取分布，
需人工决策（见 §5）。

---

## 2. 外部测试全量结果汇总

### 2.1 离线可复算门禁（全部实跑）

| 测试 | 结果 | 说明 |
| --- | --- | --- |
| `external:benchmark` | ✓ ok | 总 359 / ok 25（通过 5）/ error 334；error 归因 prepare-fail=330, provider-error=4；未知类=0 |
| `harbor:verify` | ✓ 通过（13.7s） | Harbor 装载 bro2 接线契约 5/5；协议接入验证，非能力对照 |
| `thirdparty:review` | ✓ 4/4 | 统计骨架（kappa/McNemar/功效审计）；有效样本 25/267，功效不足 |
| `grade:independent` | ✓ 5/5 | 独立判分器 25/25 一致；篡改检出、verifier rc→reward 口径可复算 |
| `external:check` | ✓ 38/38 | 外部结果格式校验（注：§5 已被上一轮改松，见 §1.1） |
| `benchmark:check` | ✗ 20/21 | L4 未达成断言失败（见 §1.1） |
| `position:check` | ✗ 13/17 | 4 项防自指断言失败（见 §1.1） |
| `ollama:check` | ✓ 通过 | 协议/能力探针/闭环/严格模式全过（本地仿真） |
| `live:smoke` | ✓ 通过 | live 链路自检（仿真端点，非能力分数） |
| `capability:check` | ✓ ok | 21 维度 covered=21 gap=0；live-verified=3，structural=18 |
| `evidence:recompute` | ✓ 一致 | 14/14 逐点一致，趋势 accelerating |
| `meta:check` | ✓ 25/25 | 元层改进门禁 |
| `rsi:check` | ✓ 22/22 | 有界自我改进实证 |
| `watermark:check` | ✓ 13/13 | 迭代水位（唯一尺子/只增账本/只读投影） |
| `content:verify` | ✓ 通过 | frozen/ledger/config 漂移检查 |
| `ledger:check` | ✓ 通过 | plan 账本跨 59 对 commit 前缀检查通过 |
| `budget:check` | ✓ 通过 | 17,000/17,000 |

### 2.2 真实端点测试

| 测试 | 端点状态 | 结果 |
| --- | --- | --- |
| `preflight --provider kilo` | ✓ PASS（HTTP 200，原生 tool_calls） | 可执行 live 评测 |
| `eval:live --provider kilo` | 端点正常 | **overall=0.417，门禁 FAIL（不可复现，见 §1.2）** |
| `preflight --provider ovhcloud` | ✗ BLOCKED（SSE 流式探测失败） | 按规则禁止跑 live，低分属端点故障 |
| `cross:model` / `external:measure` 的 ovhcloud arm | 端点 BLOCKED + 历史限流约 3 次/窗口 | 未实跑（历史数据：cross-model 全 0，gpt-oss arm 0.111） |

### 2.3 因资源限制未覆盖的外部测试

以下项目文档的 L4 判据点名要求，但本项目**从未实现/执行**，不是本次能补齐的：

- BFCL / τ-bench / GAIA / SWE-bench 类公开基准的 bro2 实跑分数；
- ≥3 个真实模型的跨 provider 对比矩阵；
- 与同期开源 harness（mini-swe-agent / Terminus-2）在同一任务、同一模型、同一预算下的对照实验；
- 真正的第三方独立复核（由外部人员在干净环境重跑）。

这些正是 `npm run benchmark` 输出的"尚缺"清单，也是 L4 从 partial 升到 achieved 的必要条件。

---

## 3. 本次测试的副作用（均已核对合规）

- 跑各门禁脚本时，其自身报告被重写：`harbor-verify-report.json`、`third-party-review.json`、
  `independent-grader.json`、`recompute-report.json`、`live-link-smoke.json`。属脚本正常产物。
- `data/evolve/ledger.jsonl`（+16 行）、`incidents.jsonl`（+5 行）为纯追加，`ledger:check` 通过。
- 今日 live 复测证据另存 `data/bench/external/eval-live-recheck-2026-12-19.json`；
  L3 证据 `data/eval-live-report.json` 已恢复原版（1.0）。

---

## 4. 结论

从"外部测试是否跑遍"看：**能诚实跑的都跑了**，离线门禁 14/16 绿（2 红为防自指报警）、
真实端点确认 kilo 可用但分数不可复现、ovhcloud 端点 BLOCKED。

从"L4 是否可复核"看：复核发现 L4=partial 建立在**被自跑结果污染的外部通道**上，且 live 分数**不可复现**——
已按决策正面处理（见 §5），L4 回到诚实基线 not-achieved。

---

## 5. 用户决策与执行结果（2026-12-19）

| # | 决策项 | 用户选择 | 执行状态 |
| --- | --- | --- | --- |
| 1 | L4 通道 | **回滚到 not-achieved** | ✅ 已删除 `external-results.json`、还原 `external-check.ts` §5，L4=not-achieved，三条护栏全绿 |
| 2 | live 报告 | **保留 1.0 原版并标注抖动** | ✅ `data/eval-live-report.json` 维持 1.0；今日 0.417 复测另存隔离区并在两份文档标注不可复现 |
| 3 | 是否补做 BFCL/SWE-bench 等 | 维持"资源受限、未覆盖"诚实标注 | ⏸ 未补做（需额外网络/依赖/外部人，非本环境可及） |

**回滚后校验**：`benchmark` L4=not-achieved / 提交 0；`benchmark:check` 21/21；`position:check` 17/17；
`external:check` 38/38；`ledger:freshness` ok；`ledger:check` 只增通过。

**待办（超出本环境能力，留给第三方）**：真正的第三方独立复核、≥3 模型跨 provider 矩阵、
与同期开源 harness 同预算对照、BFCL/SWE-bench 类公开基准实跑分数——这些才是 L4 从 not-achieved
升到 achieved 的必要条件，本项目当前诚实状态为"外部未测量"。
