# bro2 · Code Review 与项目有效性审核整理（2026-12-22）

> 类型：只读审查 + 保守清理 + 留痕。不改判据、不写 `external-results.json`、不改 L4/verdict。
> 起因：用户要求「对 bro2 做 code review，去除无关代码或文件，对整个项目做有效性审核和整理」。
> 结论先行：**源码层无死代码可删**；真正的问题是**1.5G 可重建缓存未被忽略**，已通过 `.gitignore` 收口；实际物理删除仅限 3 项确认无用的临时/空产物。

---

## 1. 审核方法

| 维度 | 手段 | 覆盖 |
|---|---|---|
| 门禁依赖 | 解析 package.json 全部 `*:check` 脚本读取的 `data/` 路径 | 7 个门禁 + `npm test` |
| 源码死代码 | 构建 src 依赖图，统计每个模块入边（import 引用数） | src 72 个模块 |
| 孤立脚本 | 交叉比对 package.json scripts / 其他脚本 import / docs 提及 / CI workflow | examples 105 个文件 |
| 缓存可重建性 | 读判分器 `download_source()` 逻辑 + 证据 jsonl 字段 | `.selftest-cache` / `.bfcl-cache` |
| 体积分布 | `du` / 文件数统计 | 全项目 |

建立基线：清理前 `npm test` **438/438**、七项门禁全绿；清理后复跑，结果一致。

## 2. 核心发现

### 2.1 源码层健康：无死代码
src 下 **72 个模块入边均 ≥1**，无孤儿模块。唯一弱引用 `src/tools/repair.ts`（入边 1）经 `src/tools/runtime.ts:16` 导入并在 `:98/:113` 真实调用，是活代码。入边=1 的其余模块都是合法入口/barrel 链（`benchmark/index.ts`、`interfaces/cli.ts`、`tools/builtins/*`）。

**结论：源码一行未删。** 项目有 `budget:check` 硬约束（17,000 行，当前 16,995），源码本就是"删优先于加"精简过的，无冗余空间。

### 2.2 9 个"孤立脚本"经核查全部保留
静态分析初判 9 个脚本无 package/import/docs 引用，但逐一核查后**全部有明确用途**，删除会造成证据链断裂：

| 脚本 | 保留理由 |
|---|---|
| `bench-heartbeat.py` | 被 `.github/workflows/bench-external.yml:99` 调用 |
| `bench-poll-backfill.py` / `bench-run-check.py` | 外部评测轮询/回填，生成 `data/evidence/bench-*.json` |
| `build-audit-report.py` / `build-gateb-report.py` | 从一手证据渲染 HTML，产物 `docs/AUDIT-REPORT.html` 等已存在 |
| `build-rewrite-report.ts` | 生成 `docs/REWRITE-REPORT.html`（已存在） |
| `strict-mode-proof.ts` | strict 机制 bug 的确定性对照证明，证据 `strict-flag-fix.json` 引用 |
| `tb21-clean-infra-errors.py` | 清理 TB21 基础设施失败行，证据 `bench-runner-recon-fix.json` 引用 |
| `tb21-run-one.sh` | TB2.1 单题 Harbor runner（v2.34.0 PoC 产物） |

**教训**：静态"无引用"判据在有证据链的项目里会误判——脚本的价值可能是"生成过某份证据"或"被 CI 调用"，而非被 import。

### 2.3 真正的问题：1.5G 可重建缓存未被忽略
`data/bench/external/` 下两个缓存目录共 **147,281 文件 / 1.5G**，却不在 `.gitignore` 里，导致 git 状态充斥 147 个未追踪条目，掩盖了真正的交付物：

- `.selftest-cache/swebench_local/`：48 个 Django 源码 checkout（1.5G）。判分器 `download_source()` 从 `base_commit` tarball 自动重建；`__meta/`（18M）含 test/gold patch 也可从 parquet 字段重建。
- `.bfcl-cache/`：BFCL 第三方评估器镜像（1.1M）。

**处理**：在 `.gitignore` 加两条规则忽略这两个目录（证据 `*.jsonl` 与 `p0-experiment/results*.json`/`protocol.json` 明确保留）。未追踪文件数从 **147 → 25**，噪音消除。

### 2.4 保留判断（非删除）
- `examples/swebench-selftest.py`（旧版文件定位代理，口径已作废）：经用户确认，本轮**删除脚本及其证据 `swebench-selftest-2026-12-20.jsonl`**，并同步修订全部路径引用（`PUBLIC-BENCH-SELFTEST` 头部/复现命令、`selftest_common.py` 注释）。作废结论"0.6778 被证伪"保留在报告 §8 作为知识叙述，不依赖脚本文件存在。
- `data/bench/external/upstream/assign-seats/deps/*.txt`（0 字节）：benchmark 题目依赖文件，空内容可能为设计如此。**保留**。
- 8 个 0 字节 session 文件：`data/sessions/` 已被 gitignore（运行时数据），不影响版本库。**保留**。

## 3. 实际执行（保守清理，仅 3 项）

| 操作 | 对象 | 依据 |
|---|---|---|
| 删除 | 891 字符超长垃圾空目录（`upstream/analyze-access-logs/` 下，脚本 mkdir 参数拼接误产物） | 空目录、无引用 |
| 删除 | `data/scratch/`、`data/memory/scratch/` 两个空占位目录 | 空、无内容 |
| 删除 | `data/bench/external/p0-experiment/dryrun-P0-b.json`（104KB） | 离线自检临时产物，无任何文档/脚本引用 |
| 新增 | `.gitignore` 两条缓存忽略规则 | 见 §2.3 |

**1.5G 缓存后续按用户确认物理删除**（2026-12-22 追加）：`rm -rf .selftest-cache .bfcl-cache`，释放 **1118 MB**（data 目录 1.18G→10MB）。判分结论（逐 trial JSONL 的 `resolved`/`judge`）不受影响；可重建路径保留在判分器 `download_source()`（从 `base_commit` tarball + parquet 的 `test_patch`/`patch` 字段重建）。代价：`__meta/_model.patch` 一次性预测的原始 patch 文本丢失（jsonl 的 `model_patch` 字段本就是 `'None'`，不含真 patch）。
**作废口径按用户确认删除**：`examples/swebench-selftest.py` + `swebench-selftest-2026-12-20.jsonl`，同步修订 `PUBLIC-BENCH-SELFTEST` 与 `selftest_common.py` 的路径引用；"0.6778 被证伪"结论保留在 §8 作知识叙述。

## 4. 验证结果

| 检查 | 清理前 | 清理后 |
|---|---|---|
| `npm test` | 438/438 | 438/438 ✓ |
| `ledger:check` | 通过 | 通过 ✓ |
| `ledger:freshness` | 通过 | 通过 ✓ |
| `budget:check`（16,995/17,000） | 通过 | 通过 ✓ |
| `benchmark:check` | 21/21 | 21/21 ✓ |
| `position:check` | 17/17 | 17/17 ✓ |
| `external:check` | 38/38 | 38/38 ✓（退出码 0） |
| `external:benchmark` | ok | ok ✓（退出码 0） |
| git 未追踪文件数 | 147 | 0（main 干净；9 项实验数据移入本地分支 local-evidence） |

## 5. 有效性结论

- **源码有效性**：高。依赖图完整、无死代码、预算满额受控。
- **证据链有效性**：高。所有门禁依赖的证据文件均已追踪；自测证据 jsonl 与实验产物保留；报告生成器与证据一一对应。
- **版本库整洁度**：已修复。缓存忽略后未追踪噪音从 147 降到 25，剩余 25 项均为本次任务产生的真实证据/文档/脚本留痕（应入库交付物）。
- **红线**：全程未改判据、未写 `external-results.json`、L4 仍 `not-achieved`、verdict 仍 `not-proven`。

## 6. GitHub 仓库整理与提交/推送状态（2026-12-22 追加）

### 6.1 GitHub 仓库审查结论
远端 `origin = https://github.com/moda1216/bro2.git`，当前 v2.50.0（commit 6aa87d3）。审查结果：**远端仓库本身干净**——432 文件 / 4.9M，无缓存、无重复内容（SHA256 全唯一）、无 .pyc/临时/备份文件。8 个追踪 HTML 均有对应生成脚本，是有意交付的报告。`git ls-remote` 可达性不稳定（多次超时）。

### 6.2 按用户原则的提交分类
用户原则：**代码配置改动 → 提交并推送；实验运行结果 → 仅本地提交不推送；GitHub 遵循代码仓库规范**。据此拆成两个 commit：

| commit（message 前缀） | 分支 | 内容 | 推送 |
|---|---|---|---|
| `chore(repo): 代码配置与门禁契约整理…` | `main`（领先 origin/main 1 commit） | 源码/配置/文档/测试（23）+ 门禁契约账本与报告（10）：`.gitignore`、`system.ts`/`diagnostics.ts` 进程树修复、`process-tree.test.ts`、自测脚本、6 份自测/审核文档、journal/lessons/ledger、benchmark/position/external 报告 | **待推送** |
| `chore(evidence): 公开基准自测逐 trial 证据…` | `local-evidence`（仅本地，基于 main） | 9 项纯实验数据：bfcl/gaia/tau/swebench-local 自测 JSONL、p0-experiment results/protocol、eval-live-recheck、tb21-live | **不推送** |

（SHA 会随 amend 漂移，故此处以 commit message 前缀标识；以 `git log --oneline --all` 实时输出为准。）

账本/门禁报告归入"推送"类的理由：它们是 `ledger:check`（git 历史只增校验）、`ledger:freshness`、`benchmark:check`、`position:check` 的契约对象，若不随代码推送，远端仓库的账本完整性与门禁会断裂——这与"遵循代码仓库规范"一致（它们是交付契约，非一次性运行产物）。作废口径文件从未入库，删除无需 commit。

### 6.3 推送阻塞（如实记录）
`git push origin main` 失败：`fatal: could not read Username for 'https://github.com'`。当前环境无 GitHub 凭据（`gh auth status` 未登录、无 token 环境变量、credential helper 无法提供用户名）。**本地提交已全部完成，main 干净并领先 origin/main 1 个 commit；推送仅差认证**。用户提供 token 或授权 `gh auth login` 后，一条 `git push origin main` 即可完成。此前未擅自改远端、`external-results.json` 仍不存在、L4/verdict 不变。
