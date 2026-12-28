# bro2 · Harness Leaderboard 横向对比后的迭代（v2.51.4，2026-12-28）

> **性质**：基于 7 题 × 3 次 × 双臂真跑的轨迹归因与 harness 可观测性迭代。绝对分仅 positioning-only（模型弱于榜单），不改 L4 / verdict、不写 `data/benchmark/external-results.json`、实验运行数据只留本地不推送。
> 原始证据：`data/bench/external/harness-lb-compare/report.json`、`trials.jsonl`、`leaderboard-7tasks-snapshot.json`；脚本 `examples/harness-lb-compare.py`、`examples/harness-lb-report.py`。

## 0. 一句话

7 题实跑暴露的问题不是「bro2 解题更差」（Δ=−0.0952，CI 上界 0、不显著），而是**16/21 次停手是 guard 熔断、10/21 撞 token 预算，而 `--quiet` 吞掉了终止原因**。本轮把归因信号与策略实验入口补齐，并把「交付物核对」做成独立可证伪策略，默认行为保持保守。

## 1. 实测基线（42/42 有效、0 error）

| 臂 | 通过 | Wilson 95% CI | 3/3 全解 | 平均耗时 |
|---|---|---|---|---|
| bro2 | 4/21 = 0.1905 | [0.0767, 0.4000] | 1/7 | 160.7s |
| minimal | 6/21 = 0.2857 | [0.1381, 0.4996] | 2/7 | 252.6s |

配对 Δ(bro2−minimal) = **−0.0952**，任务级配对 bootstrap 95% CI **[−0.2857, 0.0]**，不显著；差异只在 `constraints-scheduling`（bro2 1/3、minimal 3/3），其余 6 题结果完全一致。榜单 7 题子集换 harness 跨度中位 **0.6667**、同 harness 三次尝试内不稳定 **0.2654**，0.0952 远小于噪声量级。

## 2. 轨迹归因（推动本轮改动的证据）

- **16/21（76.2%）bro2 trial 以 `[guard]` 终止**，仅 5 个 `[completed]`；其中 15 个 guard 停手 reward=0，1 个（constraints-scheduling r3）停手前已写出正确 ICS 并 verifier 通过——guard 停手 ≠ 任务失败。
- **10/21（47.6%）token ≥ 240k**（预算上限），步数中位仅 15、最大 33（上限 60）：瓶颈是单步上下文膨胀，不是步数上限。
- 明文原因仅 3 次可见（2 次 `检测到连续 3 次相同工具调用，判定为死循环`、1 次 `超过 token 预算 240000`），其余 13 次在 `--quiet` 下无法归因。

## 3. 本轮落地改动（源码净增≤0，预算 17,045 / 17,050）

| 层级 | 改动 | 文件 |
|---|---|---|
| P0 可观测性 | `RunResult.guardKind` 结构化字段 + `RunEnd` 事件带 `guardKind`；`--quiet` 结果行保留明文终止原因（如 `[guard · 超过 token 预算 240000 · 21 步 · ...]`），不增加事件流噪声 | `src/kernel/loop.ts`、`src/interfaces/cli.ts` |
| P0 实验入口 | `AGENTOS_POLICY`（JSON，经 `parsePolicy` 白名单兜底）与 `AGENTOS_BUDGET_ADVISORY_RATIO`（0<r<1）环境变量，外部 A/B 无需改仓库配置、不放宽任何预算 | `src/index.ts` |
| P1 接地补强 | 新增独立枚举 `grounding: "verify-delivery"`：在 `require-evidence` 基础上，对「有成功工具却直接宣告完成」打回一次做通用交付物核对（最多一次）。**`require-evidence` 原语义完全不变**，RSI 晋升尺子不受影响 | `src/runtime/policy.ts`、`src/kernel/loop.ts` |
| P2 评测口径 | `HLB_TAG` / `HLB_POLICY` / `HLB_BUDGET_ADVISORY` / `--tasks` 实验臂隔离；`parse_trace` 解析 `stoppedBy`/`guardKind`/`stopReason`/`tokens`；报告新增 guard 触发率、token 触顶率、步数中位、墙钟 P95、3 次一致题数，并按 tag 分组 | `examples/harness-lb-compare.py`、`examples/harness-lb-report.py` |
| 测试 | 新增 4 个契约测试（guardKind、quiet 原因、策略白名单回退、verify-delivery 与原语义隔离），**449/449 通过**，七门禁 41/41、preflight 37/37，预算未上调 | `tests/guard-observability.test.ts` |

## 4. 策略 A/B 实测（2 题 × 3 次，旧 wrapper 镜像）

| 臂 | 有效 trial | 通过 | guard 行为 | 中位 token |
|---|---|---|---|---|
| exact（默认） | 5（1 次容器启动失败） | 0/5 | 4–10 步快速硬终止 | 67,687 |
| advisory + salience + verify-delivery + ratio=0.8 | 6 | 0/6 | 16–20 步软警告后仍升级硬终止 | 223,361 |

软警告让模型继续挣扎而非收敛，token 翻 3 倍以上且未换来通过率。按项目「默认保守变体」原则，**不切换默认策略**；新枚举与环境变量仅作为可证伪实验入口保留。新代码本身已用挂载新 `src/bin` 的真端点容器 smoke 验证：`[guard · 超过 token 预算 240000 · 21 步 · 20 次工具 · 246868 tokens]`。

## 5. 诚实边界

- A/B 为 2 题小样本、弱端点，且跑在旧 wrapper 镜像上（验证的是既有策略变体组合）；新增 `guardKind` 与 `verify-delivery` 由 4 个单元测试 + 新代码真端点 smoke 覆盖，尚未做大样本真端点增益验证。
- Δ 不显著、7 题 5 道全败存在地板效应；本轮成果是**归因能力与实验基础设施**，不宣称提升 resolve rate。
