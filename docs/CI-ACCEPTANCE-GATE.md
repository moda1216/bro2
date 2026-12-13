# CI「产出物验收门禁」反复变红的根因与防线（v2.43.0）

GitHub Actions `bro2 CI · 产出物验收门禁` = 在干净 checkout 里跑 `npm run project:status`（42 道门禁）。历史上我三次把"工作区绿"当成"CI 绿"就提交，导致 CI 红。本文记录全部根因与现在固化下来的防线。

## 三类历史事故（同一根因：工作区 ≠ 干净 checkout）

| 事故 | 现象 | 根因 | 修复 |
|---|---|---|---|
| 悬空证据 | 本地绿 / CI 红 | `eval-live-report.json` 被 .gitignore 排除，CI checkout 后缺失 | 解除 ignore、入库真报告、`capability:check` 加"证据必须 git ls-files 自证"门禁 |
| 本地依赖 | 本地绿 / CI 红 | 改坏必红测试依赖本地 `data/sessions/`，CI 无该目录 | 测试自建临时文件，用干净 worktree 验证 |
| 账本前缀 | 本地绿 / CI 红 | 只增账本跨 commit 校验需全量历史，浅克隆看不到 | checkout `fetch-depth: 0` + `ledger:check` 门禁 |

## 第四次（v2.43.0）：CPU 争抢导致的偶发超时

这次不同——证据都入库、测试无本地依赖，但 CI 仍偶发红。根因定位过程：

1. 建干净 worktree 预演 → `project:status` 40/41，唯一失败是 `test` 门禁，摘要截断在 "ok 4 - 监督闸门..."。
2. 单独逐文件跑 → 全部通过，唯 `evolve-truth-veto.test.ts` 单文件 **67s**（5 个用例各跑 8 代 RSI 进化，CPU 密集）。
3. 全量 `node --test tests/*.test.ts` 默认并发跑 45 个文件 → **321s 超时**；多个 evolve/RSI 测试并发互抢 CPU，把单文件 67s 放大数倍。
4. 加 `--test-concurrency=2` → **81s / 381 通过**。限制文件级并发让 CPU 密集长尾串行化，时长可预测。

修复（`scripts/project-status.ts`，不占源码预算）：
- test 门禁 spawnSync 加 `--test-concurrency=2`
- 超时 300s → 480s（只放宽墙钟，**不放宽任何断言**：失败仍 exit 非 0）
- 注释写明原因，防止后人误当成"放宽标准"回退

## 第五次（v2.43.1）：跨环境 ffmpeg 版本差异

`ci-rehearse.sh` 干净 checkout 预演全绿、推送后 CI 仍连续两次红（run `49091195696` / `49096981151`），失败的都是同一个测试：`adversary.test.ts` 第 7 项（image_generate / text_to_speech 的 mock 产物）。

- **根因**：mock 模式用 ffmpeg lavfi 生成 PNG/WAV。沙箱 ffmpeg 是 2026 新版（N-124111），GitHub runner 是 Ubuntu 旧版 ffmpeg——跨版本行为不一致，本机稳定过、CI 稳定败。
- **修法**：mock 产物改为**纯 Node 生成合法字节**（PNG 内嵌最小 RGBA 图、WAV 手写 RIFF/PCM 头 + 静音帧），`file`/`ffprobe` 验证格式合法。彻底去掉外部二进制依赖，零跨环境差异。live 端点路径不变。
- **关键教训**：`ci-rehearse.sh` 用沙箱工具链，能抓"证据未入库 / 本地目录依赖 / 账本浅克隆"，但**抓不到"另一台机器的旧版依赖"**。这类问题的根治不是把环境模拟得更像，而是消除环境依赖本身。

## 永久防线：`ci-rehearse.sh`

`scripts/ci-rehearse.sh`（`npm run ci:rehearse`）：**提交后、推送前**，在干净 worktree（只含 git 追踪文件 + 完整历史）里跑与 CI 完全相同的 `npm run project:status`，并预检关键证据的 `git ls-files` 入库状态。绿了才允许推送。

```bash
npm run ci:rehearse        # 默认预演 HEAD
npm run ci:rehearse <ref>  # 预演指定提交
```

纪律：**不跑 ci:rehearse 全绿，绝不 push**。这一条直接对应"工作区绿不算数，只有干净 checkout 绿才算数"。

## 判定口径不变

- 42 道阻断门禁全绿 + `ledger:check` 只增账本历史完整 = 可发布
- `leadership.verdict = not-proven`、`L4 = not-achieved` 不因 CI 绿而改变（CI 绿只证明产出物健康，不是能力分数）
