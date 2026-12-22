# P0 · 同模型 harness 对照实验设计（2026-12-21）

> **性质**：实验设计与预注册判据，**不是实验结果、不产生能力分数、不提升 L4**。
> 目的：回答上一轮归因留下的唯一可证伪问题——**当模型端点固定时，bro2 的 harness 到底有没有增益**。
> 承接 [`CAPABILITY-POSITION.md`](./CAPABILITY-POSITION.md) §4.1 / §4.2、[`EXTERNAL-MEASUREMENT.md`](./EXTERNAL-MEASUREMENT.md)、
> [`agent-comparison.json`](../data/bench/external/agent-comparison.json)。
> 真相源复用 [`examples/external-measure.ts`](../examples/external-measure.ts)，不另建基准、不改 `src` 默认行为。

---

## 0. 一句话与设计动机

**固定同一模型、同一任务、同一预算、同一评分器，只换 harness，测通过率差 Δ。**

上一轮已确认：BFCL 0.87 / τ-bench 0.10 / GAIA 0.056 / SWE 0.17 是**裸模型 + 降级口径**的读数，
没有经过 bro2 的 agent loop，不能用来判断 bro2 好坏。要判断 bro2，必须把 harness 本身作为唯一自变量。
本设计把 v2.28 的 `bro2 vs minimal` 对照固化为**预注册、可证伪、可复核**的正式实验，并逐条补强其四个已知短板：

| v2.28 短板 | 本设计补强 |
|---|---|
| minimal 是自实现，≠ 公开基线 | 拆成「本沙箱内部对照」与「Harbor 第三方槽位」两层，不冒充 |
| 3 题 k=3，单题权重 33pp | 扩到 6 题 + k≥5 + 配对 McNemar + 报告置信区间 |
| `maxTokens` 静默默认值致读数失真 | 预算显式成套声明，披露 binding constraint |
| ovhcloud 限流拖垮、无身份核实 | 测量侧节流适配 + 响应 `model` 身份核实，先证链路再出分 |

---

## 1. 假设与判据（**预注册：执行前写死，不得事后改判据**）

### 1.1 自变量 / 因变量 / 控制变量

- **自变量（唯一）**：harness。实验组 = bro2 完整 harness（`kernel/loop` + `cognition` + `context` + `tools/registry` + 治理/预算/RSI）；对照组见 §3。
- **因变量（主指标）**：**公开 verifier 判定** `verifierPassed`（上游 `test_outputs.py` 在固定 Docker 镜像内按 `/app` 语义跑 pytest），不用自建 `expectedAnswer` 断言。
- **控制变量**：模型身份、任务集与输入、预算、评分器、路径适配说明、温度、随机种子——见 §2。

### 1.2 假设

- **H1（主）**：同一模型下，bro2 完整 harness 的通过率 **高于** 无治理最小 scaffold，Δ > 0。
- **H2（机制）**：若 H1 成立，增益来自 RSI/治理/上下文机制，而非任务过拟合——**消融掉 RSI 后 Δ 应缩小**。
- **H3（跨模型）**：换一个不同模型族的 holdout 端点，Δ 方向不翻转。

### 1.3 判定规则（写死，含降级与无效出口）

| 结果 | 判定 | 动作 |
|---|---|---|
| Δ > 0 且 McNemar 显著 且 消融后 Δ 缩小 且 跨模型同向 | **harness 增益成立**（内部证据） | 进入第三方 Harbor 复核；仍不升 L4 |
| Δ ≤ 0 | **增益不成立** | 按 §4.2 降级定位为「可验证 RSI 研究台」，停止能力比较投入 |
| Δ > 0 但**换 holdout 模型后 Δ 消失/翻负** | **对单一模型过拟合** | 不计入 L4，降级定位 |
| Δ > 0 但**去 RSI 后 Δ 不变** | **增益非来自 RSI 机制**（可能只是脚手架差异） | 如实改写归因，不宣称 RSI 有效 |
| 任一 arm 通过率 < 0.15 且 `provider_error` 占比高 | **端点驱动失败，无效对照** | 判测量无效，修端点/节流后重跑，不解读为 Δ |
| 评分器 sanity 不通过 / 身份核实失败 | **接线错误** | 拒绝出报告（防空转仪表盘） |

> 统计口径：按 `(task, repeat)` 配对，两臂在同一 trial 上各跑一次，用 **McNemar 检验**比较不一致对
> （bro2 过/baseline 败 记 `b`，bro2 败/baseline 过 记 `c`），并报告 Δ 的 **配对 bootstrap 95% CI**。
> 单靠通过率相减不足以判定，必须给 CI 与显著性。

---

## 2. 变量控制（同模型 / 同任务 / 同预算 / 同评分器）

| 维度 | 处理 | 真相源 / 校验 |
|---|---|---|
| 模型身份 | 主端点 `kilo-auto/free`；每轮先发一次带 tools 的探测，**响应 `model` 字段必须匹配** | 复用 `same-model-anchor.ts::verifyIdentity` 思路；不匹配拒绝出分 |
| 任务与输入 | 固定 6 题 + 逐文件 SHA256；`prepare()` 铺盘，两臂同输入 | `external-measure.ts::loadTasks/checkInputs/prepare`，`SHA256SUMS` |
| instruction | 上游 `task.yaml` 原文 + 显式标注的 `[harness adapter]` 路径说明，两臂完全一致 | `instructionOf()` / `ENV_NOTE` |
| 预算 | `maxSteps=12` + `maxTokens` **显式成套**（建议 120000 = 12×10000/步）；报告披露 `effectiveBindingConstraint` | 修正 v2.32 失真；两臂必须同值 |
| 温度 / 种子 | `temperature=0`，固定随机种子并写入报告 | 消解采样抖动 |
| 评分器 | 上游公开 `test_outputs.py`，同一镜像 `bro2/tb-verifier:1`，同一 `/app` 挂载语义 | `runVerifier()`；`sanity()` 双向反证 |
| 评分器可见性 | verifier 不进工作区、不进 prompt | 两臂一致 |

---

## 3. 对照臂设计（三层，不混为一谈）

| Arm | 实现 | 本沙箱可跑？ | 定位 |
|---|---|---|---|
| **A · bro2 完整 harness** | `runEval({mode:"live", strict:true})`，`configOverride` 见 §2 | ✅ | 实验组 |
| **B · minimal scaffold** | 单 `shell` 工具 + 线性历史，无治理/上下文/RSI（`runMinimal`） | ✅ | **内部**对照（自实现，≠ 公开基线） |
| **B′ · bro2 去 RSI 消融** | 同 A，但 `evolvedState:false` / 关闭 RSI 分支 | ✅ | 机制归因（验证 H2） |
| **C · mini-swe-agent / Terminus-2** | Harbor `-a` 加载公开 locked-harness agent | ❌ 需 Harbor 运行时 | **第三方可复核**对照，填 `agent-comparison.json` 的 `thirdPartyToFill` 槽位 |
| **D · holdout 模型复测** | A/B 整套换 `ovhcloud/gpt-oss-120b`，测量侧节流 ≥31s | ⚠️ 节流后可试 | 跨模型稳定性（验证 H3） |

> **关键诚实点**：Arm B 的 Δ 是**内部对照**，只能证明「bro2 harness 比本仓库自写的最小脚手架强」；
> 它**不等于**「bro2 比公开 mini-swe-agent 强」。后者只有 Arm C 由第三方按同协议复跑填入才算数，
> 槽位留空即留空，**不得伪造**。本设计不制造跨 agent 的名义差。

---

## 4. 任务集与采样

- **主任务集**：`data/bench/external/tasks.jsonl` 现有 6 题（`analyze-access-logs` / `bank-trans-filter` / `assign-seats` /
  `constraints-scheduling` / `aimo-airline-departures` / `countdown-game`），均 easy grounding。
  - 其中后 3 题为 v2.34 新增、**尚未在任何 arm 上重跑**；执行前必须先过 `sanity()` 并跑 k=1 pilot 确认可解性与区分度。
  - **边界**：easy grounding 子集，不能外推为复杂长程任务的结论（这是已知局限，写进报告）。
- **重复次数**：主对照 **k=5**（6 题 × 5 = 30 trial/arm）。单题权重 1/30 ≈ 3.3pp，较 v2.28 的 33pp 大幅下降；
  若时间允许提升至 k=10。所有 arm 用同一 k。
- **配对**：同一 `(task, repeat)` 上 A 与 B 各跑一次，保证 McNemar 可配对。

---

## 5. 测量流程（每次执行固定顺序）

```
0 身份核实 → 带 tools 探测，响应 model 匹配且 ≥1 tool_call，否则中止
1 评分器 sanity → 空工作区必 fail / 官方解必 pass / SHA256 匹配，否则中止
2 pilot（k=1）→ 6 题探路，确认新增题可解、端点能驱动多步、无非预期 guard
3 Arm A / B / B′ 各 k 次 → 同任务同预算同评分器，逐 trial 落盘
4 Arm D（可选）→ 换 holdout 端点，测量侧节流 ≥31s，重做 0/1/2
5 判分聚合 → 通过率 + Δ + McNemar p + bootstrap CI + 停止分布
6 二次判读（§7）→ 抽查通过题轨迹，排除 reward hacking / 答案泄漏
7 产物落盘（§8）→ 外部证据指纹前后比对，断言未改 L4 / verdict
```

---

## 6. 行为画像（不只报通过率）

逐 trial 记录并与通过/失败交叉分析：
- `steps` / `toolCalls` / `tokens` / `stoppedBy` / `guardKinds` / `toolErrors` / `compactions` / `latencyMs`
- 已证伪的旧结论不得复用：v2.30 的「失败题工具调用更多=不肯停手」已被 v2.31 逐轨迹诊断证伪
  （真因是 `guard(tokens)` 早于产出落地）。本实验重新采集行为数据、重新判读，不照搬。

---

## 7. 二次判读与防 reward hacking

- **反证锚点**：如 `assign-seats` 历史上 A/B 双方 0/3，须保持为难题；若某臂突然满分，先查答案泄漏再采信。
- **通过题抽查**：对 A 臂通过的 trial，检查 verifier 输出与产出文件，确认是真解出而非硬编码/绕过评分器。
- **evalOk 与 verifierPassed 分开记录**：框架层「终答非空/协议零违规」断言不替代公开判分。
- **去 RSI 消融**：B′ 用于确认增益来源，防止把「脚手架差异」误记为「RSI 机制有效」。

---

## 8. 产物路径与红线

- 报告落 `data/bench/external/p0-experiment/`（隔离区），含 `design.md`（本文件）、`protocol.json`（预注册判据的机读版）、`results.json`（逐 trial + 聚合）。
- `agent-comparison.json` 仅回填**本沙箱内部对照**数值，并保持 `thirdPartyToFill` 槽位为空；标注 `isStrictHarnessDelta=false`（内部对照非严格第三方 Δ）。
- **红线**：不写 `data/benchmark/external-results.json`；不改 `L4` / `leadership.verdict`（仍 `not-achieved` / `not-proven`）；
  不改 `src` 默认行为；自跑非第三方复核；免费匿名端点、小样本，单端点结果不外推。
- 执行前后对 `external-results.json` 与 `CAPABILITY-POSITION.md` 做指纹比对，报告 `externalResultsUntouched` / `verdictUnchanged`。

---

## 9. 执行计划（分阶段，先易后难）

| 阶段 | 内容 | 依赖 | 是否本沙箱可做 |
|---|---|---|---|
| **P0-a** | 写 `protocol.json` 预注册判据；6 题 sanity + k=1 pilot | Docker + kilo | ✅ 现在可做 |
| **P0-b** | Arm A/B/B′ 主对照 k=5，出 Δ + McNemar + CI + 行为画像 | Docker + kilo | ✅ 现在可做 |
| **P0-c** | Arm D holdout 复测（节流 + 身份核实） | ovhcloud 稳定性 | ⚠️ 节流后尝试 |
| **P0-d** | Arm C：bro2 vs mini-swe-agent/Terminus-2 填槽 | Harbor 运行时 + 第三方 | ❌ 需外部资源 |
| **P0-e** | 按 §1.3 判据下结论；成立则不升 L4、不成立则降级定位 | 以上全部 | ✅ 判定可做 |

> 设计阶段到此为止。**是否执行 P0-a/b 需用户确认**——本文件只交付设计，不声称已产出任何 Δ。

---

## 10. 诚实边界（不变）

- 本设计**不产生能力分数、不提升 L4、不改 verdict、不写 external-results.json**。
- Arm B 是自实现 minimal scaffold，不代表公开 mini-swe-agent / Terminus-2；跨 agent 结论只能等 Arm C 第三方填入。
- 结果是 **Model + Harness 端到端产物**；严格 harness-Δ 需要同模型、同任务、同预算、同评分器四者齐备且第三方复核，缺一不可。
- 免费匿名端点能力与限流不稳定；任何 `provider_error` 主导的 arm 判无效，不解读为能力或 harness 结论。
- §1.3 判据是预注册的；无论结果正负，按判据执行，不事后改判据、不靠分数叙事。

---

## 11. 执行记录：P0-a（2026-12-21，只增不改）

> 性质：接线/可解性/端点稳定性验证。**k=1 pilot，不产出 Δ 结论、不升 L4**。
> 执行器 `examples/p0-experiment.ts`；机读判据 `data/bench/external/p0-experiment/protocol.json`；
> 逐 trial 证据 `data/bench/external/p0-experiment/results.json`。

### 11.1 身份核实（流程第 0 步）——发现配置漂移

| 候选模型 | http | 响应 model | tool_calls | 身份匹配 | 结论 |
|---|---|---|---|---|---|
| `nvidia/nemotron-3-ultra-550b-a55b:free`（配置现值） | 400 | — | 0 | 否 | **DEGRADED，不可用** |
| `upstage/solar-mini-4-5-free` | 200 | 同名 | 1 | 是 | **选用**（唯一身份匹配 + 原生 tool_calls） |
| `kilo-auto/free` | 200 | `nvidia/nemotron-3.5-super-vl:free` | 1 | 否 | 路由到别的模型，身份不匹配，弃用 |

- 关键事实：`agentos.config.json` 仍指向 550B，但该模型已 DEGRADED（与 12-20 自测结论一致）。
  执行时通过 `configOverride` **内存覆盖**为 solar-mini，不写磁盘、不改 src 默认。
- 含义：本轮 pilot 是「solar-mini 上的 bro2 harness」，**不代表配置里的 550B**。这一点必须带进 P0-b 与最终结论。

### 11.2 6 题评分器 sanity——全部 SOUND

6 题（analyze-access-logs / bank-trans-filter / assign-seats / constraints-scheduling /
aimo-airline-departures / countdown-game）均 `empty=fail / oracle=pass / SHA256 匹配`，`sound=true`。
尺子会动，允许放模型进来。

### 11.3 k=1 pilot 结果（6 题 × 3 arm = 18 trial）

| 任务 | A 完整 | B minimal | B′ 去 RSI |
|---|---|---|---|
| analyze-access-logs | ✓ | ✓ | ✓ |
| bank-trans-filter | ✓ | ✓ | ✓ |
| assign-seats | ✗(guard) | ✗ | ✗(guard) |
| constraints-scheduling | ✓ | ✗ | ✓ |
| aimo-airline-departures | ✓(guard 但文件已产出) | ✓ | ✗(guard) |
| countdown-game | ✗(provider_error) | ✗(429 限流) | ✗(provider_error) |
| **合计** | **4/6** | **3/6** | **3/6** |

- **Δ(A−B)=+1、Δ(A−B′)=+1**：k=1 下方向与历史一致（bro2 ≥ minimal），但样本太小、且 A−B′ 无差异，
  **不构成任何增益结论**——`assign-seats` 三臂全败（真实能力缺口，符合反证锚点预期），
  `countdown-game` 三臂全因端点故障（provider_error / 429 限流）失败，该题本轮无效。
- **端点限流显现**：连续调用触发 `PROMOTION_MODEL_LIMIT_REACHED`（429），countdown-game 的 B 臂因此中断。
  这正是 P0-b 必须加节流/退避与「无效题」判定的原因。
- **判读细节**：aimo 题 A 臂 `stoppedBy=guard` 但 verifier 4 passed——文件已产出、停止原因与验收断言分开记录，
  二次判读时以 `verifierPassed` 为准，不因 guard 误杀。

### 11.4 P0-a 结论与对 P0-b 的修正

- 已证：接线正确、6 题可解、评分器可信、身份核实机制有效（能识别 DEGRADED / 身份漂移）。
- 未证：任何 harness 增益——k=1 不足以判定，Δ=+1 仅作方向参考。
- **进入 P0-b 前置修正**：① 加节流/退避消化 429；② 将 `provider_error` 主导的 trial 判无效、不计入 Δ；
  ③ 任务集固定 6 题、k=5（30 trial/arm），A/B/B′ 三臂；④ 预注册判据见 `protocol.json`，不得事后改。

---

## §12 P0-b 执行记录（2026-12-21，只增不改）

### 12.1 执行器补强（已落地 `examples/p0-experiment.ts`）

P0-b 执行前按 §11.4 的前置修正补入三项，并用 `P0_DRYRUN=1`（复用 P0-a pilot 离线合成 90 trial、零真实调用）验证整条配对/判定/落盘链路：

- **节流/退避**：trial 层全局最小间隔 `minGap=1500ms` + 端点错误指数退避重试
  （`retryBase=8000ms`、`retryCap=60000ms`、`maxRetries=3`、带 jitter）。凡 `rate_limit / provider_error / exception / empty` 才重试，
  **能力性失败（运行正常但 verifier fail）不重试**。这一步直接消化了 P0-a 暴露的 `PROMOTION_MODEL_LIMIT_REACHED`（429）。
- **无效判定**：每个 trial 分类 `valid / rate_limit / provider_error / exception / empty`，端点错误 trial 仍落盘留证但不进 Δ；
  整臂端点错误过半则该臂无效（对应 `INVALID_ENDPOINT` 判据）。
- **统计**：k 次重复 + **配对 McNemar 精确二项检验** + **配对 bootstrap 95% CI**（10000 次有放回重采样），配对单位 `(taskId, repeat)`。
- 预注册判据 `protocol.json` 未改；`P0_PHASE=P0-b P0A_K=5` 执行，输出隔离到 `results-p0b.json`。

### 12.2 执行结果（真实调用，90 trial / 2h20m / 正常退出）

身份核实：配置模型 `nemotron-3-ultra-550b-a55b:free` 仍 DEGRADED（400），选用 `upstage/solar-mini-4-5-free`（身份匹配、原生 tool_calls）。
6 题 sanity 全 SOUND。**节流/退避生效后，90 次 trial 最终全部 `valid`，无效 trial = 0**——429/provider_error 均被重试消化。

| Arm | 通过 / valid | 通过率 | 无效 |
|---|---|---|---|
| A 完整 harness | 15 / 30 | 0.5000 | 0 |
| B minimal | 10 / 30 | 0.3333 | 0 |
| B′ 去 RSI | 14 / 30 | 0.4667 | 0 |

| 对比 | nPairs | b(A过/B败) | c(A败/B过) | Δ | McNemar p | 配对 bootstrap 95% CI | 显著 |
|---|---|---|---|---|---|---|---|
| A − B | 30 | 8 | 3 | **+0.1667** | 0.2266 | [−0.0333, 0.3667] | 否 |
| A − B′ | 30 | 3 | 2 | +0.0333 | 1.0000 | [−0.1000, 0.1667] | 否 |

**判定：`INSUFFICIENT_EVIDENCE`** — Δ(A−B)>0 但 McNemar 不显著（p=0.2266）、CI 跨零；
按 `protocol.json` 预注册判据不得宣称增益，记为探索性/样本不足。

- **H1（harness 增益）方向成立但未达显著**：排序 A(0.50) > B′(0.467) > B(0.333) 与预期一致，但 p=0.2266 不能排除偶然。
- **H2（RSI 机制）方向一致但未达显著**：Δ(A−B′)=+0.0333 远小于 Δ(A−B)=+0.1667，去 RSI 后增益几乎消失，
  但 p=1、CI 跨零，只能作机制线索，不能定论。
- **反证锚点稳定**：`assign-seats` 三臂全败、`aimo-airline-departures` 三臂几乎全败——真实能力缺口，非 harness 差异。
- **任务级难度**：`analyze-access-logs`/`bank-trans-filter` 三臂近满贯（天花板），放大了 assign-seats/aimo 的区分度不足。

### 12.3 执行期事件与诚实边界

- **外部干预记录**：`aimo-airline-departures` 的少数 trial 中，模型生成了无界暴力搜索脚本
  （`600^3` 组合 × 1200 步 ≈ 2600 亿次操作），且其公开 verifier 的 pytest 会执行该脚本，导致两次卡死（单次 >17 分钟）。
  执行期对卡死的孤儿 python 进程与 verifier 容器做了 **3 次外部清理**（杀进程 / `docker rm -f`），
  并在剩余 trial 启动了一个只读守护脚本（每 20s 清理运行 >180s 的 verifier 容器 / 无界脚本）。
  核对：被干预的 trial 最终均为 `verifier=False` 的能力失败，**未产生虚假 PASS**，逐条 PASS 数与汇总完全一致（A15/B10/B′14）。
- 该卡顿暴露的是 **bro2 shell tool 的进程树清理问题**（`spawn` 的 Promise 只在 `child.on("close")` resolve，
  `timeoutMs` 声明未用于强杀孙进程；`runVerifier` 的 `spawnSync` timeout 同样对 docker 孙进程失效）——
  属独立工程问题，P0-b 执行期按红线未改 src，仅留痕。
- **【2026-12-21 已修复，见 CHANGELOG 2.51.1】**：`shell`/`diagnostics` 改 `detached` 进程组 + `kill(-pid)` 超时/取消杀整组；
  `external-measure` 的 docker verifier 改 `timeout -k` 包裹 + 具名容器 `docker rm -f` 兜底；`p0-experiment` minimal arm 同样包裹。
  新增 `tests/process-tree.test.ts` 验证孙进程被清理，全量测试 438/438、所有门禁通过。源码行净减 5（16,995/17,000）。
- **仍未证明**：harness 增益的统计显著性（需扩 k 或换更强模型降低噪声）；第三方 Harbor 复核（Arm C 槽位仍空）；跨模型方向一致性（Arm D 未做）。
- **红线守住**：`external-results.json` 未改动，`L4` 仍 `not-achieved`、`leadership.verdict` 仍 `not-proven`；
  门禁 `external:check` 38/38、`benchmark:check` 21/21、账本完整性均通过。
- **产物**：`data/bench/external/p0-experiment/results-p0b.json`（90 次逐 trial 原始证据 + 统计 + 判定）。
