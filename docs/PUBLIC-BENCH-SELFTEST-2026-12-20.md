# bro2 · 公开基准补充自测报告：τ-bench / GAIA / SWE-bench（2026-12-20）

> 性质：**自跑自测**，非第三方复核。适配器为 bro2 自建
> （`examples/tau-selftest.py` / `gaia-selftest.py` / `swebench-local-selftest.py`；
> 旧版 `swebench-selftest.py` 文件定位代理口径已证伪作废并移除，见 §8），
> 判分器分别为对应基准的官方实现或明确定义的降级代理指标。
> 结果只写隔离区 `data/bench/external/{tau,gaia,swebench-local-django}-selftest-2026-12-20.jsonl`，
> **不进 `external-results.json`、不改 L4、不改 verdict、不可对标公开 leaderboard**。
> 本报告不产生任何"领先"证据，仅作内部能力参考。

---

## 1. 结论摘要

承接 `docs/BFCL-SELFTEST-2026-12-20.md`，本轮把上一版记为"数据 HF 不可达、未覆盖"的
三个基准也全部实跑。每个基准 30 题 × 3 次 = 90 trial，三个共 **270 次真实模型调用**。

| 基准 | 判分口径 | 题数 | trial | pass@1 / 命中率 | 口径真实性 |
|---|---|---|---|---|---|
| τ-bench (retail) | 官方 `Env.calculate_reward`（数据库状态哈希） | 30 | 90 | **9/90 = 0.1000** | 官方判分器，单轮规划口径 |
| GAIA (validation) | 官方 `question_scorer`（exact-match） | 30 | 90 | **5/90 = 0.0556** | 官方判分器，无浏览/文件工具 |
| SWE-bench Lite | 降级：patch 文件定位命中 | 30 | 90 | ~~61/90 = 0.6778~~（**已作废**） | **非 resolved rate**，代理指标 |

> **⚠️ SWE-bench 该行已修订**：文件定位代理指标经证伪（dummy 基线即 0.50）后作废，
> 已改用本地真判分得到 **resolved rate 4/24 = 0.1667**。详见 **§8 修订**。以下 §4.3 保留原文历史痕迹。

- 270 次调用 **全部 status=ok、零端点故障**。
- **三个基准不可横向比较**：判分口径完全不同（τ/GAIA 是官方能力判分，SWE-bench 是文件定位代理），
  分数高低只反映各自口径，不构成"某基准更强"的结论。
- 所有数字来自逐 trial 证据 JSONL 的末行 summary 与逐题重算，可复核。

---

## 2. 为什么这轮能跑（上版"不可达"卡点的解除）

`docs/BFCL-SELFTEST-2026-12-20.md` 与 12-19 复核报告曾把 τ-bench/GAIA/SWE-bench
记为"数据 HF 不可达、需移植 mock 环境、非本环境可及"，建议只跑 BFCL。本轮逐一排查后
**全部找到可达通道**，用户要求"不要找借口要找方法"，故按同一标准补齐：

| 基准 | 上版判定 | 本轮解除方法 |
|---|---|---|
| τ-bench | "需移植 mock 环境状态机" | `pip install git+https://github.com/sierra-research/tau-bench.git` 直接拿到官方包（含完整 env/tools/判分器），无需移植；commit `59a200c6` 固定 |
| GAIA | "数据 HF 不可达" | `huggingface.co` 直连超时，但 ① 数据在 `camel-ai/camel` GitHub raw 镜像（metadata.jsonl，SHA 与 HF LFS 一致）；② 官方 scorer 在 `hf-mirror.com` 可达。两条通道都固定 SHA256 |
| SWE-bench | "数据 HF 不可达" | `hf-mirror.com` 可达 `princeton-nlp/SWE-bench_Lite` parquet（300 题，SHA 固定） |

**固定坐标与校验**（全部下载后强制 SHA256，防数据漂移）：

| 资产 | 来源 | SHA256 |
|---|---|---|
| GAIA validation metadata | camel-ai/camel raw | `9b0431f2...e7` |
| GAIA 官方 scorer.py | hf-mirror | `0d44c07f...e2` |
| τ-bench 官方包 | sierra-research/tau-bench | commit `59a200c6` |
| τ-bench retail tasks_test | 官方包内 | `6f094689...a4` |
| SWE-bench Lite parquet | hf-mirror | `7a21f37b...b4` |

---

## 3. 统一口径与红线

- **模型**：`upstage/solar-mini-4-5-free`（kilo 免 key 网关，OpenAI 兼容）。
  2026-12-20 实测唯一稳定：550B (`nemotron-3-ultra-550b-a55b:free`) 已 DEGRADED、
  `deepseek-r1`/`qwen3-235b` 404、`gpt-oss-120b` 超时。**本分数不代表 550B**。
- **选题**：每个基准取数据文件原始顺序前 30 题（固定、可复现），每题 3 次独立调用。
- **判分**：GAIA/τ-bench 用官方判分器；SWE-bench 用明确定义的降级代理指标（见 §4.3）。
- **红线**：只写隔离区；不进 `external-results.json`；L4 仍 `not-achieved`、verdict 仍
  `not-proven`；不可对标公开榜单（公开榜用不同模型/harness/采样口径）。

---

## 4. 逐基准结果

### 4.1 τ-bench（retail）

- **判分器**：官方 `Env.calculate_reward`——把模型 action 序列应用到 fresh 数据库，
  与 gold actions 应用后的数据库状态哈希比较（`r_actions = data_hash == gt_data_hash`），
  并检查 `outputs` 文本。判分器自检：gold actions → reward=1.0，空 actions → reward=0.0（已验证）。
- **口径偏离**：τ-bench 原协议是【多轮 user simulator + agent + 工具环境】；本自测是
  【单轮规划】——把 `task.instruction` + 全部工具 schema 一次给模型，让它输出完整 action 序列。
  缺少 user simulator 的逐轮信息补齐，分数显著低于官方榜单是预期的。
- **结果**：pass@1（trial 平均）**9/90 = 0.1000**；全过题（3/3）**3/30**；至少过 1 次（pass@3）**3/30**。
  90 trial 零错误。通过集中在 task#10/#12/#25 三题（且恰好 3/3 稳定通过），其余 27 题稳定失败——
  抖动小。模型平均每次只输出 1.16 个 action（gold 通常 5+），"单轮一次规划出完整多步序列"是主要短板。
  **注意**：这是单轮规划口径 + 弱小模型的读数，不代表官方多轮协议下 τ-bench 的水平。

### 4.2 GAIA（validation）

- **判分器**：官方 leaderboard `question_scorer`（exact-match，含数字/列表归一化）。
- **口径偏离**：GAIA 原设计假设 agent 带浏览/文件/代码工具；本自测是【纯文本模型、无工具】，
  127 道无附件题中取前 30。分数显著低于官方榜单是预期的。
- **结果**：pass@1（trial 平均）**5/90 = 0.0556**；全过题（3/3）**0/30**；至少过 1 次（pass@3）**4/30**。
  90 trial 零错误。按 Level：L1 1/24、L2 3/51、L3 1/15——连最易的 L1（官方设定"很强的 LLM 可解"）
  也只 1/24，因为多数 L1 题仍需联网检索/事实查证，而本自测模型无浏览工具。4 题至少过 1 次但
  无题 3/3 全过，抖动明显——再次印证"单次分数不可作稳定证据"。
  **注意**：这是纯文本无工具口径，不代表带浏览/文件工具 agent 的 GAIA 水平。

### 4.3 SWE-bench Lite（降级判分，重点注意）

- **⚠️ 无法复现官方判分**：SWE-bench 官方判分 = Docker 容器内应用 `model_patch` 后跑
  `FAIL_TO_PASS`/`PASS_TO_PASS` 得 resolved rate。本沙箱 `registry-1.docker.io` 不可达，
  `swebench/*` 镜像拉取失败（已实测留痕），**无法复现官方 harness**。
- **降级指标**：只判【patch 文件定位命中】——模型 patch 修改的源文件是否命中 gold patch
  修改的文件。这是可复现、可证伪的"补丁定位能力"代理，**不是 resolved rate、不是榜单分数、
  不可对标**。gold patch 只用于判分对照，绝不喂给模型。
- **结果**：文件定位命中率 **61/90 = 0.6778**；patch 成形率 **90/90 = 1.0000**；
  平均文件 Jaccard **0.5889**；全过题（3/3 命中）**18/30**、至少过 1 次 **22/30**。
  90 trial 零错误。模型**总能**输出合法 unified diff（成形率 100%），但约 1/3 未命中 gold 修改的源文件。
  **再次强调：0.6778 是"补丁定位命中率"，不是 resolved rate，不是 SWE-bench 分数，
  不能与任何公开榜（如 SWE-bench Lite/Verified 的 resolved%）比较。** 它只说明模型常能猜对"该改哪个文件"，
  完全不保证补丁内容正确、测试能过。

---

## 5. 失败模式与稳定性

- **端点健壮性**：三个基准共 270 次真实调用全部 `status=ok`、零 error。期间并发打免费网关触发限流，
  适配器的指数退避重试消化了 429/超时，全程无数据丢失（BFCL 已验证的同一套重试机制）。
- **抖动（不可复现）**：
  - τ-bench 抖动最小：30 题中 27 题三次结果一致（3 题全过、24 题全败），3 题有波动；
  - GAIA 抖动最大：4 题至少过 1 次但**无一题 3/3 全过**——靠幸运蒙对的答案无法复现；
  - SWE-bench 文件定位较稳：18/30 题 3/3 稳定命中，22/30 至少命中 1 次。
  这与 12-19 复核发现的"live 分数不可复现"、BFCL 自测"10/90 题抖动"同源——
  **单次分数不宜作为稳定证据**，故本报告统一给 pass@1 / 全过题 / pass@3 三种口径。
- **能力短板**：τ-bench 模型单轮只规划 1–2 个 action（金标准 5+），暴露"多步工具序列规划"弱项；
  GAIA 无工具下无法做事实检索，低分是工具依赖的诚实反映；SWE-bench 约 1/3 题未定位到正确文件。
- **口径局限**：τ-bench 缺 user simulator（单轮）、GAIA 缺浏览/文件工具、SWE-bench 缺 Docker 判分，
  三者都是"降级/无工具"条件下的保守读数，只作内部参考，不可外推为官方基准成绩。

---

## 6. 复现命令

```bash
cd /workspace/agent-os
python3 examples/tau-selftest.py --limit 30 --repeat 3 \
  --model upstage/solar-mini-4-5-free \
  --out data/bench/external/tau-selftest-2026-12-20.jsonl
python3 examples/gaia-selftest.py --limit 30 --repeat 3 \
  --model upstage/solar-mini-4-5-free \
  --out data/bench/external/gaia-selftest-2026-12-20.jsonl
python3 examples/swebench-local-selftest.py --repo django --limit 24 --repeat 1 \
  --out data/bench/external/swebench-local-django-2026-12-20.jsonl
```

逐 trial 原始证据（含每次输出与判分明细）在各自结果 JSONL，末行为 summary 记录。

---

## 7. 结论与边界重申

- 三个基准都是**真实的自跑自测**：真实公开基准数据 + 官方判分器（SWE-bench 为明确降级代理）
  + 真实模型网关调用，可复现。
- 但它们**不是**第三方复核、不是官方 harness 完整口径、不代表 550B、不可对标榜单、不改变 L4。
- SWE-bench 尤其只是文件定位代理指标，**不能**报成 resolved rate。
- 对 L4 的价值：证明 bro2 具备"接入多种公开基准并用官方/明确判分器自测"的工程能力，
  但**升 L4 仍需真正的第三方独立复核 + 跨 provider 矩阵 + 同预算对照**（见
  `docs/L4-INDEPENDENT-REVIEW.md` 与 `docs/EXTERNAL-TEST-REVIEW-2026-12-19.md`）。

---

## 8. 修订：SWE-bench 从"文件定位代理"改为本地真判分（2026-12-20 追加）

> 本节是对 §1/§4.3 的**自我纠错**，保留原文历史痕迹（只增不改）。触发：用户质疑
> "SWE-bench 降级成文件定位，这个结论有依据吗"。核查后确认原降级的**指标选择**依据不足，
> 故补做本地真判分，用真实测试执行结果替换文件定位代理指标。

### 8.1 原降级的依据复核：部分成立，但推论过头

- **成立的部分**：官方 SWE-bench harness 强制依赖 Docker（官方 FAQ 原话
  "Can I run evaluations without using Docker? **No.**"）。实测本环境三条通道全失败：
  `registry-1.docker.io` 直连超时；腾讯加速器对 `swebench/*` 返回 `denied`；daocloud 明确
  "this image is not in the allowlist"。故"拿不到官方 Docker 镜像"是**事实**。
- **不成立的部分**：原报告称"因此只能降级成文件定位命中率"——这个推论不成立。判分所需
  数据其实全在官方 parquet（`test_patch`/`FAIL_TO_PASS`/`PASS_TO_PASS`/`base_commit`），
  源码可经 codeload 下载，Python 环境可用 conda 建。上一轮未穷尽"本地建环境真跑测试"这条路，
  是可行性调查不彻底。

### 8.2 文件定位代理指标本身的证伪对照

用同一批 30 题做 dummy 基线对照，证明 0.6778 严重高估能力：

| 判分方式 | 命中率 |
|---|---|
| dummy：完全不看 issue，固定猜 10 个高频文件 | **0.5000** |
| 原代理：模型 patch 文件集合与 gold 有交集即命中 | **0.6778** |

模型高频输出文件与 gold 高频文件高度重合（`django/db/models/fields/__init__.py`、
`django/utils/autoreload.py` 等"常见 bug 文件"），说明该指标主要测"会不会猜常见文件名"，
净增益仅 0.18，且口径是"碰对一个文件就算"。**该指标已作废，不再作为 SWE-bench 成绩。**

### 8.3 本地真判分方法与判分器自检

新建 `examples/swebench_local_judge.py`（本地判分器）与
`examples/swebench-local-selftest.py`（适配器），判分语义与官方一致：

```
reset 到 base_commit → git apply model_patch → git apply test_patch → 跑 FAIL_TO_PASS →
resolved = patch 应用成功 且 所有 F2P 通过
```

- **环境**：conda Python 3.8（Django 3.0/3.1 官方配方），非官方 Docker 镜像（如实标注）。
- **判分器自检**（每题先跑，不通过不出分）：gold patch → resolved=1；空 patch → 0；
  错误 patch（改错值）→ 0；gold 重复 → 1。24 题自检**全部通过**。
- **修复的两个隐蔽 bug**：① `git clean -fd` 误删 patch 文件 → meta 移出源码目录；
  ② `git reset` 后 `.pyc` 缓存导致读到旧代码 → 每次 reset 清 `__pycache__`。
- **patch 容错**：`git apply --recount --ignore-whitespace` 自动修正 hunk 行数声明（弱模型
  常把 `@@ -a,b` 的 b 写错但改动内容正确），这是 patch 工具标准容错，**不改模型实际改动内容**。

### 8.4 真实结果（替换 0.6778）

口径：24 个 Django 题（SWE-bench Lite test split 前 24 个 Django instance），每题 1 次，
oracle 文件检索（给模型 issue + gold 触及文件的源码片段，官方论文合法变体），
kilo 真实端点 `upstage/solar-mini-4-5-free`，本地真 F2P 判分：

| 指标 | 值 |
|---|---|
| **resolved rate（真 F2P 判分）** | **4/24 = 0.1667** |
| patch 成功应用 | 6/24 = 0.25 |
| 应用成功且 F2P 通过 | 4/24 |
| 应用成功但测试失败 | 2/24（11583、11848） |
| 判分器 selfcheck 通过 | 24/24 |
| 端点故障 | 0（2 题源码下载 IncompleteRead 经重试解决） |

resolved 的 4 题：django-10914、11039、11049、11179。

- 证据：`data/bench/external/swebench-local-django-2026-12-20.jsonl`
  （24 trial + 1 summary，每条含 `resolved`/`patch_applied`/`test_out`）。
- 缓存源码：`data/bench/external/.selftest-cache/swebench_local/`（base_commit tarball + git 快照）。
- 生成 patch 缓存：`preds-django24-oracle.json`。

### 8.5 与原代理指标的对比与诚实边界

- **0.1667（真判分）vs 0.6778（文件定位代理）**：差异巨大，证实代理指标严重高估。
  真判分才是 issue 是否被修复的可靠信号。
- **口径边界**：① 环境是 conda py3.8 非官方 Docker 镜像，依赖版本可能有细微差异；
  ② resolved 只用 F2P（官方还需 P2P 全过），本口径略宽；③ oracle 文件检索给了模型相关源码，
  比纯裸 issue 公平，但与 BM25 检索/完整 agent 口径不同；④ 弱模型单轮、无 agent 工具链，
  不代表 550B 或官方 harness 水平；⑤ **不可对标公开 leaderboard、不改 L4/verdict**。
- **astropy 6 题**未纳入本轮真判分：其多版本（1.3/4.3/5.1/5.2）+ C 扩展编译环境成本极高且脆弱，
  本轮聚焦环境可控的 24 个 Django 题；这 6 题的 SWE-bench 真判分状态记为**未完成**，不编造分数。
- **结论**：用户对降级依据的质疑成立。SWE-bench 自测最终采用本地真判分得到 0.1667，
  而非文件定位代理的 0.6778。这体现了"判分器能用官方语义就用官方语义、代理指标必须证伪"的原则。
