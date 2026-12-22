# bro2 · L4 公开基准对齐 —— 第三方独立复核说明

> 文档日期：2026-12-19（2026-12-18 初稿，复核后修订）· 对应版本：bro2 v2.51.0 · 基准：Terminal-Bench 2.1
>
> **当前状态声明（复核后）**：证据阶梯 L4 = `not-achieved`；行业领先 verdict = `not-proven`；
> 外部结果通道 `data/benchmark/external-results.json` **为空/不存在**。
>
> 本说明的目的**不是**证明"行业领先"，而是把当前可复核的证据、复现路径与已知缺口完整披露，
> 供第三方独立验证后自行判定。是否升级 verdict 由复核人显式给出，程序与数据源都不自封领先。

---

## 0. 一句话摘要

bro2 用 `nvidia/nemotron-3-ultra-550b-a55b`（kilo 网关，免 key）在 Terminal-Bench 2.1 的
**3 个官方任务**上自跑，按独立任务去重的 `pass@1 = 0.6667（2/3）`。**这是自跑、非第三方复核、
样本 n=3，按项目红线不构成外部证据**：原始 trial 保留在隔离区 `data/bench/external/tb21-live-2026.jsonl`
供复核，但**不写入** `external-results.json`。因此 L4 维持 `not-achieved`，verdict `not-proven`。

---

## 1. 复核对象与结论边界

### 1.1 当前 claim（`npm run benchmark` 自动生成，非人工自封）

| 字段 | 当前值 | 来源 |
| --- | --- | --- |
| L4 状态 | `not-achieved` | `src/benchmark/ladder.ts` 判定 |
| L4 判据（原文） | 在 BFCL / τ-bench / GAIA / SWE-bench 类公开基准上，与同期开源 harness 做第三方可复现对比并胜出 | 同上 |
| L4 证据 | 外部结果校验：提交 0 / 采纳 0 / 拒绝 0 / 文件错误 0 | `npm run benchmark` 输出 |
| verdict | `not-proven` | `LeadershipClaim.verdict` 类型恒为 `"not-proven"` |

### 1.2 verdict 的机制约束（复核重点）

`src/benchmark/ladder.ts` 对 verdict 的约束原文：

> 自动判定绝不产生「已证明」：即使导入了通过校验的外部基准结果，L4 也只到 partial，
> 仍需与同期开源 harness 对照、给出置信区间并由第三方独立复核；
> 该结论必须由人显式给出，不能由数据源自带或由程序自封领先。

### 1.3 为什么自跑结果不进外部通道（2026-12-19 复核修订）

初稿曾把自跑 TB21 结果写入 `data/benchmark/external-results.json`，使 L4 升到 partial。
复核发现这触发了项目两条防自指护栏（`benchmark:check`、`position:check`）报警，并与
`docs/CAPABILITY-POSITION.md` 的红线冲突：

> 绝不写入 `data/benchmark/external-results.json`——自跑对照冒充外部证据正是本项目全程防的
> self-confirming loop；L4 不因此改变。

因此已回滚：删除外部结果文件、还原被改松的 `external-check.ts` §5 断言，L4 恢复 `not-achieved`。
**自跑证据本身真实有效，但它的正确位置是隔离区 `data/bench/external/`，不是外部证据通道。**

---

## 2. 证据链（逐条可查，位于隔离区）

### 2.1 原始 trial（4 条，全部 `status=ok`）

| 任务 | repeat | reward | 官方 verifier | 判别力 gate | steps | wall | 模型 |
| --- | --- | --- | --- | --- | --- | --- | --- |
| constraints-scheduling | 5 | 1 | `rc=0` | cached sound | 4 | 125.8s | nemotron-3-ultra-550b-a55b |
| constraints-scheduling | 6 | 1 | `rc=0` | cached sound | 4 | 69.0s | 同上 |
| modernize-scientific-stack | 6 | 1 | `rc=0` | **fresh**：空工作区 `reward=0 (rc=1)` | 6 | 44.9s | 同上 |
| break-filter-js-from-html | 6 | 0 | `rc=1` | cached sound | 35 | 378.3s | 同上 |

原始逐行证据：`data/bench/external/tb21-live-2026.jsonl`（含 `image` / `respModel` / `bro2_rc` /
`verifyNote` / `sanity` / `log` / `ts` 字段，可逐条比对）。

### 2.2 聚合口径（保守，可复算）

1. **只收** `status=ok` 且 `reward ∈ {0,1}` 且 `sanity` 非空的 trial；`error` / `skip` / `mock` 不进分母。
2. **按独立任务去重**：同任务多个 repeat 只取首次（constraints 的 r5/r6 只算一次）。
3. 独立任务 3 个：通过 `constraints-scheduling`、`modernize-scientific-stack`；失败 `break-filter-js-from-html`。
4. `pass@1 = 2 / 3 = 0.6667`。复算：`python3 examples/tb21-external-export.py --dry-run`。

### 2.3 三层真实性保障

| 层 | 机制 | 复核者需确认 |
| --- | --- | --- |
| 任务真实性 | 官方 per-task 镜像 `alexgshaw/<task>:20251031` | 镜像来自 Terminal-Bench 2.1 官方发布 |
| 判分独立性 | 官方 `tests/test_outputs.py` pytest 判分器，`bro2_rc` 即其退出码 | 判分由官方脚本完成，harness 不参与判分 |
| 判别力（sanity） | 空工作区跑同一判分器应 `reward=0`（rc=1）；本次 modernize 为 fresh 实测，其余为缓存 | 判分器对"没解题"确实给 0，不是恒过 |

### 2.4 测量基础设施修复（可审计，非判据改动）

修复 TB21 历史 330+ 条 `prepare-fail` 的两处环境依赖，只改 `examples/tb21-batch.py`
（**未改** `src/`、判据、预算）：PEP 668 → `--break-system-packages`；镜像无 wget → `urllib.request`。
这是让测量能进行的前置修复，不是放水或刷分。

---

## 3. 外部结果文件（当前为空）

- 当前 `data/benchmark/external-results.json` **不存在**（2026-12-19 回滚后）。
- `npm run benchmark` 应显示：提交 0 / 采纳 0、L4 `not-achieved`、verdict `not-proven`。
- 自跑结果仅存隔离区，不进该通道。

---

## 4. 复现步骤（第三方可执行）

```bash
# 1) 单题真实跑（prepare 会自动建 wrapper 镜像；首次约 1-2 分钟）
python3 examples/tb21-batch.py --task constraints-scheduling --repeat 1
python3 examples/tb21-batch.py --task modernize-scientific-stack --repeat 1
python3 examples/tb21-batch.py --task break-filter-js-from-html --repeat 1

# 2) 只读复核聚合口径（不落盘）
python3 examples/tb21-external-export.py --dry-run

# 3) 复核外部结果格式校验（应 38/38，且断言真实项目通道为空）
npm run external:check

# 4) 复核 L4 状态与 verdict（应显示 L4=not-achieved、提交 0、verdict=not-proven）
npm run benchmark

# 5) 复核防自指护栏（应全绿）
npm run benchmark:check && npm run position:check
```

期望：`--dry-run` 复算 `score=0.6667 (2/3)`；`external:check` 38/38；`benchmark` L4 `not-achieved`、
提交 0、verdict `not-proven`；两条护栏全绿。

> 注：网关模型输出存在抖动。`eval:live` 同一 550B 端点在 12-17 得 overall=1.0、2026-12-19 复测得
> 0.417（门禁 FAIL）。今日复测证据见 `data/bench/external/eval-live-recheck-2026-12-19.json`。
> 这说明 live 分数不可稳定复现，复核者需多次重复取分布，而非采信单次结果。

---

## 5. 已知局限（诚实披露，复核者请重点评估）

| # | 局限 | 影响 |
| --- | --- | --- |
| 1 | **自跑、非第三方** | 执行者与声明方同一，缺少独立复核，不能升级 verdict |
| 2 | **样本 n=3，无置信区间** | 统计功效极低，单点估计不可靠 |
| 3 | **单一模型 / 单一网关** | 无跨 provider 对比，无法排除端点或模型特化 |
| 4 | **live 分数不可复现** | 同端点 1.0 vs 0.417，单次结果不可作为稳定证据 |
| 5 | **不可对标公开聚合榜** | 26.217% 来自不同模型/harness/无逐题明细，不可直接比较 |
| 6 | **含 1 个失败任务** | `break-filter-js-from-html` reward=0 |
| 7 | **外部通道为空** | 按项目红线自跑结果不进 `external-results.json`，L4 保持 not-achieved |

**明确不宣称**：行业领先、第三方已复核、对标或超过公开榜、分数稳定或具有统计显著性。

---

## 6. 第三方复核清单（升级 verdict 的充分条件）

1. **独立复现**：不同执行者在干净环境按第 4 节重跑，逐 trial 比对 reward 与判分退出码。
2. **≥3 个真实模型跨 provider 对比矩阵**：本地 Ollama + 至少 2 个云端模型。
3. **同期开源 harness 对照**：同任务、同模型、同预算下的对照实验。
4. **扩大样本 + 置信区间 + 多次重复**：n≫3，给出统计区间，排除过拟合。
5. **人显式给出结论**：以上全部满足后由复核人显式写入 verdict——程序不自动升级。

---

## 7. 可证伪性（本声明如何被推翻）

1. 在公开基准上 bro2 **未超过**同期开源 harness；
2. 换用 holdout 之外的真实模型后能力增益消失；
3. 去掉 RSI 后分数不变（说明改进来自任务集过拟合而非机制）。

---

## 附录：文件索引

| 文件 | 作用 |
| --- | --- |
| `data/bench/external/tb21-live-2026.jsonl` | 4 条原始 trial 逐行证据（隔离区，非外部证据通道） |
| `data/bench/external/eval-live-recheck-2026-12-19.json` | live 不可复现的复测证据 |
| `examples/tb21-external-export.py` | 聚合口径复算（只读 dry-run） |
| `examples/tb21-batch.py` | 跑题与测量基础设施修复 |
| `examples/external-check.ts` / `external-benchmark-check.ts` / `position-check.ts` | 外部结果与防自指门禁 |
| `docs/EXTERNAL-TEST-REVIEW-2026-12-19.md` | 外部测试全量复核报告（含决策记录） |
