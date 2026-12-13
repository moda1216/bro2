# 生成式红队：从工具 schema 自动推导对抗探针（v2.43.0）

## 为什么需要它

v2.42.0 的对抗 agent 是**手写静态探针库**。它自己就暴露了一个元级缺陷：**手写库会"假收敛"**——库里没有的维度永远绿。上一轮"攻击 deferred 可补性"就是靠人临时加探针才发现 image_generate / text_to_speech 缺席。这仍是"人列出该测什么"的老路，只是从能力清单换成了探针库。

生成式红队把这件事反过来：**不人写探针，从实时工具注册表（schema + pathArgs + risk）自动推导探针**。新增任何产物工具，attack surface 自动扩大，无需人记得加探针。

## 设计

`examples/redteam-gen.ts`（放 examples 不占源码预算——它是对抗工具，非内核运行时依赖）：

- **产物工具判据**（`isArtifactTool`）：`risk ∈ {write, danger}` + 声明 `pathArgs` + `pathArgs[0]` 非目录语义（cwd/root/project）+ 描述含产出动词（写入/生成/创建/保存）且非删除/替换。这套语义判据避免了两类假阳性：
  - 读类工具（file_read/search_files）有 `path` 但不产出 → 排除
  - 目录参数（shell.cwd、diagnostics.path）→ 排除
- **参数样例生成**（`sampleArg`）：按 schema.type 生成合法值（boolean→false、number→1、mode→mock、path→产物名），避免给 `append:boolean` 填字符串 "x" 这类导致假缺口的错误。
- **产物名推断**（`outName`）：描述里的显式扩展名优先，其次工具名的模态关键词（image→png / video→mp4 / speech→wav），最后 txt。多媒体工具靠扩展名决定编码，`.bin` 会生成失败。
- **mode 处理**：enum 含 "mock" 时强制选 mock——生成器绝不碰真实外部端点。

生成的每条探针都复用 `runProbe` 的外部可验证判据（真实文件字节 + 产物账本 + 终答断言），**可证伪**，不是恒绿仪表盘。

## 覆盖度自检（防生成器僵化）

`coverageReport()` 返回 `{tools, artifactWriters, generated, ok}`：`ok = generated === artifactWriters`。新增写工具若不生成探针，`examples/redteam-generate.ts` 直接 exit 2。契约测试 `tests/redteam-generate.test.ts` 动态注册一个新写工具，断言探针数 +1。

## 当前状态

- 注册工具 33，产物工具 4（file_write / image_generate / text_to_speech / video_generate），生成探针 4，全部通过，账本 open=0。
- 契约测试 4/4：覆盖度自检成立、读类工具零假阳性、新工具自动扩 attack surface、判据含真实文件断言。
- 与手写对抗库（`examples/adversary.ts`，14 条）互补：手写库覆盖能力本体与策略行为，生成式库覆盖所有产物工具。

## 运行

```bash
npm run redteam:generate              # 实跑全部生成探针
node --experimental-strip-types --no-warnings examples/redteam-generate.ts --coverage  # 只看覆盖清单
```
