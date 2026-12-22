# bro2 · BFCL 自测报告（2026-12-20）

> 性质：**自跑自测**，非第三方复核。适配器为 bro2 自建（`examples/bfcl-selftest.py`），
> 判分用 BFCL 官方 AST checker，数据/evaluator 固定 commit + SHA256 校验。
> 结果只写隔离区 `data/bench/external/bfcl-selftest-2026-12-20.jsonl`，
> **不进 `external-results.json`、不改 L4、不改 verdict、不可对标公开 leaderboard**。
> 本报告不产生任何"领先"证据，仅作内部能力参考。

---

## 1. 结论摘要

用 kilo 网关真实端点跑 BFCL 三类（simple_python / multiple / parallel），
每类 30 题 × 3 次 = 90 trial，三类共 **270 次真实函数调用 + 官方 AST 判分**。

| 类别 | 题数 | trial 数 | pass@1（trial 平均） | 全过题（3/3） | 至少过 1 次（pass@3） |
|---|---|---|---|---|---|
| simple_python | 30 | 90 | **83/90 = 0.9222** | 26/30 | 29/30 |
| multiple | 30 | 90 | **75/90 = 0.8333** | 22/30 | 27/30 |
| parallel | 30 | 90 | **76/90 = 0.8444** | 24/30 | 26/30 |
| **overall** | **90** | **270** | **234/270 = 0.8667** | 72/90 | 82/90 |

- 270 次调用 **全部 status=ok**（无端点故障），判分全部由官方 AST checker 给出。
- 三种口径都列出以避免"单一数字误导"：pass@1 是每次调用独立判分（与官方 per-run 口径一致）；
  全过题/pass@3 反映稳定性。

---

## 2. 重要前提与诚实边界（先读）

### 2.1 模型变更：原 550B 已 DEGRADED

本次自测**原计划**用 `nvidia/nemotron-3-ultra-550b-a55b:free`（即 bro2 此前 live 报告用的 550B）。
2026-12-20 实测该模型在 kilo 网关被 **DEGRADED**——连纯文本对话都返回
`"DEGRADED function cannot be invoked"`，与 12-19 复核发现的"live 分数不可复现"同源（网关不稳定）。

改用 kilo 网关上实测 tool_calls 稳定的免 key 模型 **`upstage/solar-mini-4-5-free`**
（另测 `scaledown/toolcall-fast:free` 对多函数请求持续 502 而弃用）。
**因此本分数不代表 550B 的能力，只代表 upstage/solar-mini-4-5-free 经 bro2 适配后的表现。**

### 2.2 适配器自建、非官方 harness

bro2 代码库原本**没有 BFCL 接入实现**（唯一现成公开基准是 Terminal-Bench 2.1）。
本适配器 `examples/bfcl-selftest.py` 是本次新建：数据拉取 → Gorilla 函数定义转 OpenAI tools
（含 `.`→`_` 名字转换）→ kilo 调用 → 解析 tool_calls → 官方 AST checker 判分。
这**不是 BFCL 官方 leaderboard 的 harness 口径**，不可与官方榜单分数直接比较。

### 2.3 不进 L4 / 不可对标

按项目 `CAPABILITY-POSITION.md` 红线：自跑对照冒充外部证据正是要防的 self-confirming loop。
故本结果**只写隔离区**，不进 `external-results.json`，L4 保持 `not-achieved`、verdict 保持 `not-proven`。
公开榜单（BFCL 各类 SOTA）使用不同模型、不同 prompt/harness、不同采样口径，**不构成对标**。

---

## 3. 可复现方法

固定坐标：
- 数据/evaluator commit：`6ea57973c7a6097fd7c5915698c54c17c5b1b6c8`（ShishirPatil/gorilla）
- 数据文件 SHA256 已写入适配器 `EXPECTED_SHA`，下载后强制校验（11 个文件全部 64 字符校验通过）
- 选题：每类取数据文件**前 30 题**（固定顺序，可复现）
- 模型：`upstage/solar-mini-4-5-free`（kilo 网关免 key）
- 判分：BFCL 官方 `bfcl_eval/eval_checker/ast_eval/ast_checker.py`（未改判分逻辑；
  仅对 `model_config` 用最小 stub 提供 `underscore_to_dot=True`，这是 BFCL 官方对
  OpenAI 兼容模型的等价路径）

复现命令：

```bash
cd /workspace/agent-os
python3 examples/bfcl-selftest.py \
  --categories simple_python,multiple,parallel \
  --limit 30 --repeat 3 \
  --model upstage/solar-mini-4-5-free \
  --out data/bench/external/bfcl-selftest-2026-12-20.jsonl
```

原始逐 trial 证据（含每次 tool_calls 与 checker 明细）在结果 JSONL，末行为汇总记录。

---

## 4. 失败模式与稳定性

36 次判错分布：

| 原因 | 次数 | 说明 |
|---|---|---|
| 函数数量不符（漏调/多调） | 24 | 集中在 parallel 类，模型对"同时调用多个函数"的指令漏调，是真实能力短板 |
| 找不到匹配函数 | 4 | 函数名/签名匹配失败 |
| 参数类型/嵌套类型错 | 3 | 嵌套结构参数类型不符 |
| 参数值不在候选集 | 3 | 枚举值/精确值偏差 |
| 可选参数缺失 | 2 | 应给未给 |

- **稳定性**：90 题中 10 题三次结果不一致（约 11%），与 12-19 发现的"live 分数不可复现"一致，
  说明**单次分数不宜作为稳定证据**——这也是本报告同时给 pass@1 / 全过题 / pass@3 三种口径的原因。
- **端点健壮性**：270 次调用全部成功，但期间出现若干 502/超时由适配器指数退避重试消化；
  原 550B 与 scaledown 模型均因网关问题不可用，仅 upstage 模型稳定跑完全程。

---

## 5. 结论与边界重申

- 这是**真实的自跑自测**：真实公开基准数据 + 官方判分器 + 真实模型网关调用，270 次可复现。
- 但它**不是**第三方复核、不是官方 harness 口径、不代表 550B、不可对标榜单、不改变 L4。
- 对 L4 的价值：证明 bro2 具备"接入公开基准并用官方判分器自测"的工程能力，
  但**升 L4 仍需真正的第三方独立复核 + 跨 provider 矩阵 + 同预算对照**（见
  `docs/L4-INDEPENDENT-REVIEW.md` 与 `docs/EXTERNAL-TEST-REVIEW-2026-12-19.md`）。
