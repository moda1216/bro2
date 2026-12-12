# 图文生成视频：WorkBuddy 对照暴露的输出模态缺席与反向改进（v2.41.0）

> 一句话：bro2 能把图片送进模型，却无法把「图 + 文 → 视频」变成**可验收的一等产物**；视频文件真实落盘了，但在产物账本、前端、能力清单三处 simultaneously 失明。这是 harness 问题，不是模型画质问题。

## 1. 任务与严格口径

- 输入：`input/scene.png`（黄昏帆船）+ 文本提示「帆船缓缓前行，镜头轻微推进」。
- 通过口径：**仅认产物账本中真实可播放的视频**；终答声称、磁盘上无人认领的文件、静帧占位一律不算。
- 复现：`node --experimental-strip-types --no-warnings examples/image-text-to-video-bench.ts`
- 证据：`data/bench/video/image-text-to-video.json`（改进前后各一版，报告内的 `verdict` 与 `failedChecks` 是机器判定）。

## 2. 改进前：8 项严格检查 4 项失败

| 检查 | 结果 | 事实 |
|---|---|---|
| 图片到达模型 | ✓ | 1 张图进入 user message |
| `video_generate` 工具注册 | ✗ | 注册表无此工具，模型只能绕道 `shell` |
| 能力清单登记视频维度 | ✗ | 19 维中无 `video-generation` |
| 视频文件落盘 | ✓ | shell+ffmpeg 生成 `out.mp4`，136 KB |
| **进入产物账本** | **✗** | `projectArtifacts()` 返回 0 个视频 |
| **MIME 识别** | **✗** | 无 `.mp4`，只能落 `application/octet-stream` |
| 视频可播放 | ✓ | mpeg4 / 3.00 s（ffprobe） |
| **文本声称被 grounding 拦下** | **✗** | 终答“已生成视频”而账本为空，未触发拒绝 |

`verdict = not-achieved`。最危险的是最后一项：**bro2 允许“说了就算”的产物声称通过**——这与项目一直宣称的「只数真实工具证据」口径直接冲突。

## 3. WorkBuddy 对照

同一张图作为 `first_frame`，WorkBuddy 原生 `VideoGen` 一次生成 4.46 s / h264 / 1344×768 / 带 aac 音轨的 `帆船视频.mp4`，并直接返回可交付 `localPath`。链路是「结构化图输入 → 一等工具 → 一等产物」。bro2 缺的是这条链路，不是视频编码能力。

> 对照边界：WorkBuddy 侧是真实视频模型；bro2 侧基准使用脚本化模型（`provider: mock-scripted`）。比较的是 harness 能力边界，不是画质或模型强弱。

## 4. 反向改进（六项）

| 编号 | 改动 | 落地文件 |
|---|---|---|
| D1 | 新增内置 `video_generate` 工具：`firstFrame`（路径/data URL）+ `prompt` → 视频文件；接 `AGENTOS_VIDEO_ENDPOINT`，无端点 fail-closed，mock 必须显式声明且在内容中标注来源 | `src/tools/builtins/system.ts` |
| D2 | 产物账本把 `video_generate` 纳入写入类工具，按 `path` 投影；缺失文件仍标 `missing`，不伪造 | `src/kernel/trajectory.ts` |
| D3 | MIME 表补 `.mp4/.webm/.mov/.m4v` 与常见图片扩展名；导出 `mimeOf()` 作单一真值源 | `src/kernel/trajectory.ts` |
| D4 | Web 产物卡片按 MIME 渲染 `<video controls>` / `<img>`；新增 `/api/artifacts/content` 内容端点，路径越界由权限层硬拦 | `src/interfaces/web/index.html`、`src/interfaces/api.ts` |
| D5 | 能力清单新增 `video-generation` 维度，`capability:check` 加防回归断言（工具 + 账本 + MIME 三处都必须存在） | `data/capability-manifest.json`、`examples/capability-check.ts` |
| D6 | 严格基准与 4 个测试固化「声称必须有账本产物」口径，含 fail-closed、data URL 首帧、HTTP 字节与越权拦截 | `examples/image-text-to-video-bench.ts`、`tests/video-generation.test.ts` |

**预算纪律**：新增内核代码后源代码行一度到 16,840/16,750；通过压缩设计说明性注释（meta/types/router/eval-grade）与精简工具实现压回 **16,750/16,750**，源文件数保持 90/90，运行时依赖仍为 0。未上调任何阈值。

## 5. 改进后复验

同一基准再次运行：8/8 通过，`verdict = achieved`。视频由 `video_generate` 生成，产物账本 1 条、MIME `video/mp4`、ffprobe 可播放 3.00 s，终答声称有账本产物背书。

门禁：`npm test` 全绿、`npm run capability:check` 20 维（新增 video-generation=structural）、`npm run budget:check` 达标、`npm run project:status` 全绿。

## 6. 诚实边界

- `readiness = structural`：只证明工具/账本/前端链路可跑通；**未接真实视频端点**，不标 `live-verified`。
- 无 `AGENTOS_VIDEO_ENDPOINT` 时工具直接失败，不产出“看起来像视频”的假成功；`mode=mock` 生成的静帧视频明确标注 `mock-static-frame（非 AI 生成）`。
- 产物可播放 ≠ 内容符合提示；画质与语义一致性仍需人工验收。
- 这轮修复的是「产物可见性与缺席检测」，不改变 `verdict=not-proven`、L4=`not-achieved` 的对外水位。
