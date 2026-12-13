# 对抗 Agent：bro2 进化机制的外部眼睛（v2.42.0）

## 1. 为什么需要它——两次同构缺席的根因

多模态输入缺席约 36 个版本、图生视频"有工具不消费首帧"，两次都是**同一根因**：所有门禁只检查「清单里声明的能力是否实现」（`verify.ts` 查 L0-L7、`capability:check` 查清单维度）。**尺子上没有的刻度量不出来**——`video-generation` 在清单出现前，没有任何机制会去测它。

`capability:check` 依赖人把"应有能力"写进清单；人遗漏什么，门禁就失明什么。这不是门禁实现的问题，是"声明驱动"的固有盲区。

对抗 agent 补的是另一条正交路径：**不读声明，主动发起任务，只用外部可验证证据判据**。清单越满它越高兴（attack surface 更大），清单为空它照样能发现能力缺席。

## 2. 它不是恒绿仪表盘——可证伪契约

对抗 agent 的每条探针都必须能失败。`tests/adversary.test.ts` 用 6 个用例钉死这点：

| 用例 | 证明什么 |
|---|---|
| 真实工具调用 → 通过 | 正常路径能过 |
| 缺席工具 → 必失败 | 能发现工具缺席 |
| 声称写文件但零落盘 → 必失败 | 产物判据读真实字节，不信终答 |
| 监督闸门 fail→pass 才 fixed | 修复未被验证就仍 open |
| `forbidEventContains` 抓声明/实现不一致 | 字符串层面的假能力会被抓 |
| 外部 ffprobe 判据读不到 hash → 必失败 | 证据不依赖我方字符串，独立可验 |

## 3. 监督闭环（这是之前一直缺的环节）

```
探测 → 缺口归因 → 改进建议 → 【修复】→ 监督复验(fail→pass) → fixed → 再探测 → 收敛
```

关键：`supervise(before, after, probe)` 只有在 `before.passed=false && after.passed=true` 时才置 `fixed`；改了但没改善保持 `needs-work`。账本 `data/plan/adversary.jsonl` 只增，记录每次判定。无人值守循环 `examples/adversary-loop.ts` 跑到达连续 2 轮零缺口且 open=0 才宣告收敛。

## 4. 自检升级：对抗 agent 自己也被对抗

第一轮对抗全绿时,我发现自己设计的 `adv-video-firstframe` 只查字符串 `"首帧已消费"`——把 hash 烧进 metadata 就能骗过它，视频画面其实与输入图无关。这是**判据共谋**（攻防双方都是我写的）。

修法分两层：
1. 判据从字符串升级为**外部可验证属性**：`expectCommand` 直接跑 ffprobe 回读视频 metadata，要求里面的首帧 hash **等于输入图的真实 SHA256**；
2. 实现从"写死文案"升级为**真实读首帧字节**：`video_generate` mock 模式把首帧字节编码进视频帧序列（极小图降级纯色但 hash 仍真实计算并烧进产物 metadata）。

这样要骗过对抗 agent，必须真的消费首帧字节——字符串造假过不了 ffprobe。

## 5. 接入进化机制

- `EvolveOptions.adversarialProbes`：每代进化前调用，缺口数与失败信号并列记入 `GenerationRecord.adversarialGaps`；
- `bin/agentos.ts` 的 `evolve` 命令默认接线：每代读取红队账本 open 缺口数；实测 `[对抗] 本代探测到 N 个缺口` 正常输出；
- 对抗模块从 `src/rsi/index.ts` 一等导出（`runProbe`/`supervise`/`readGaps`/`appendGap`）。

## 6. 本轮对抗发现并修复的缺口（每轮只说缺什么、改了什么）

| 轮次 | 缺口 | 改动 |
|---|---|---|
| 2 | 图生视频不消费首帧；终答臆造写文件未被 grounding 拦 | mock 首帧改为真实编码；`grounding=require-evidence` 补上"零工具+声称动作"拦截 |
| 7 | 视频工具漏 `join` import 导致产物不存在 | 补导入（对抗 agent 抓到，全量 lint 未配置漏检） |
| 9 | 首帧判据可被字符串造假 | 升级为 ffprobe 外部 hash 判据 + 工具真实读首帧字节 |

| 10-12 | 首轮"收敛"是假收敛——探针库不含 deferred 可补性攻击 | 新增 `adv-deferred-image-gen`/`adv-deferred-tts` 探针，逼出并补齐 `image_generate`（真实 PNG）、`text_to_speech`（真实 WAV），两者复用端点适配+fail-closed+产物账本模式 |

收敛状态：14 项探针、连续 2 轮零新增缺口、open=0、fixed=5。**假收敛教训**：探针全绿不等于无缺口——若探针库本身不全（没覆盖"deferred 但可低成本补"的维度），绿是假象。收敛判定必须附带"探针库是否覆盖了所有可补维度"的审视，否则对抗 agent 只是另一个恒绿仪表盘。剩余 3 个 deferred（web-search/browser-control/audio-input）是真需外部服务或浏览器运行时、mock 会伪造语义的维度，属合理 deferred，不再生成可补探针。

## 7. 复现命令

```bash
node --experimental-strip-types --no-warnings examples/adversary.ts --round 1   # 单轮探测
node --experimental-strip-types --no-warnings examples/adversary.ts --supervise  # 监督复验 open 缺口
node --experimental-strip-types --no-warnings examples/adversary-loop.ts --max 10  # 无人值守直到收敛
npm test -- --test-name-pattern=对抗   # 对抗 agent 自身可证伪契约
```
