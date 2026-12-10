# bro2 × WorkBuddy 工作台复刻设计（v2.40.0）

> 目标：用 bro2 的 Web 前端完整复刻 WorkBuddy 的工作界面与交互，并通过这个过程**反向改进 harness**——
> 前端展示的每一项能力都必须有内核事实源支撑，不允许画一个空壳按钮。
> 这是"能力缺席镜头"的一次实战：从用户任务视角问"WorkBuddy 有而 bro2 没有的维度是什么"。

## 1. 靶子：WorkBuddy 的真实功能面（来自官方文档）

WorkBuddy = 全场景 AI 工作台，与传统 AI 对话的区别是"**交付可验收的结果**"：

| 区 | WorkBuddy 功能 | bro2 现状 | 差距 |
|---|---|---|---|
| 顶部工具栏 | 关于/编辑/窗口 + 场景胶囊（办公/代码/设计/生图） | 有 preset/model 选择，无场景入口 | 部分 |
| 侧边栏 | 任务列表**按文件夹分组**、搜索、状态筛选、多任务并行、底部用户 | 有会话列表 + 运行态，无分组/搜索/筛选 | 部分 |
| 对话区 | 任务标题栏、消息列表、输入框、上传文件、顶部操作 | 有（SSE/审批/图片/文件/分叉） | 已覆盖 |
| 结果区 | **概览 / 产物**切换、全部文件、变更、预览 | 只有 trace/ledger/replay/MAF 技术面板 | **缺失产物视图** |
| 能力扩展 | 技能 / 连接器 / 资料库 / 自动化 / 专家 | 后端都有（skills/connectors/memory/automation/MAF），前端零散 | 未统一呈现 |

### 核心诊断

bro2 有 WorkBuddy 的"形"（三区布局、多会话、SSE 白盒），但缺它的"魂"——
**产物（Artifact）不是一等公民**。WorkBuddy 卖点是交付可验收的结果；bro2 的 `file_write`/`apply_patch`
只在 Trajectory 里留下 `tool.call` + `tool.result` 文本，没有"本次任务产出了哪些文件"的结构化清单。
结果区因此只能显示技术 trace，无法回答用户最关心的问题："我的文件在哪？内容是什么？"

**这就是反向改进的核心**：让 harness 从只增事件流里投影出产物账本，前端结果区才有真实数据源。

## 2. 反向改进：harness 新增能力（不是画皮）

### 2.1 Artifact 账本（内核纯函数）

新增 `src/kernel/artifacts.ts`：`projectArtifacts(events, workspace)`，从 Trajectory 事件投影产物清单：

- 从 `tool.call` 里筛出写类工具（`file_write` / `file_edit` / `apply_patch`）的 `arguments.path`
- 配对同 `callId` 的 `tool.result`，**只保留 ok=true**（失败的写入不是产物）
- 读取工作区文件真实内容 + 大小 + MIME 推断（按扩展名），路径经 `validatePath` 二次校验
- 输出 `Artifact { path, name, ext, sizeBytes, mime, turn, step, seq, preview }`

**诚实边界**：
- 产物从事件投影，不新建第二套状态源（符合单一事实源红线）
- 只反映"工具报告成功写入"的文件；磁盘已被外部删除的产物标记 `missing`，不伪造内容
- 预览按文本读取，二进制文件只给大小与类型，不冒充可预览

### 2.2 会话搜索 / 分组 / 状态筛选（内核方法）

`SessionManager.list()` 已有元数据。新增纯函数投影：
- `filterSessions(meta[], { query, status, folder })`：按标题/preset 关键字、状态、文件夹过滤
- 文件夹由 `SessionMeta.title` 前缀约定或未来 tag 支撑，当前用 preset 作为"分组"维度，不虚构字段

### 2.3 API 新增只读端点

- `GET /api/artifacts?session=<id>` → 产物清单（带真实内容预览）
- `GET /api/sessions` 扩展 `q/status/folder` 查询参数（向后兼容）

## 3. 前端复刻（index.html，不进代码预算）

严格对齐 WorkBuddy 四区：

1. **顶部工具栏**：品牌 + 场景胶囊（日常办公/代码开发/设计创意/生图）+ 连接状态 + preset/model
2. **侧边栏**：搜索框 + 状态筛选（全部/进行中/已完成）+ 按 preset 分组的任务列表 + 新建/分叉 + 底部用户信息
3. **对话区**：任务标题栏（可编辑/分叉/导出）+ 消息流 + 工具卡片 + 多模态输入（图片/文件）
4. **结果区**：Tab = 概览 / 产物 / 文件 / 变更 / 白盒；产物 Tab 展示 artifact 卡片（可预览内容、一键复制）

**保持 bro2 差异化**：白盒 Tab 保留 trace/ledger/replay/MAF——这是 WorkBuddy 没有、bro2 独有的能力，不为复刻而丢掉。

## 4. 反向改进闭环（复刻 → harness 的收益）

| 复刻要求 | 暴露的 harness 缺口 | 反向改进 |
|---|---|---|
| 结果区"产物" | 产物无结构化账本 | `projectArtifacts()` 内核投影 + 门禁 |
| 侧边栏"搜索/筛选" | 会话只有 list，无查询投影 | `filterSessions()` 纯函数 + 测试 |
| 场景胶囊 | preset 无场景分类标签 | 前端映射 + status 暴露 presets（已有） |
| "全部文件/变更" | 产物缺 size/mime/missing 状态 | Artifact 结构补齐 |

## 5. 诚实边界（不可突破）

- 这是**界面与交互复刻**，不是"bro2 达到 WorkBuddy 产品规模"的结论
- 产物账本是"工具报告成功写入的文件"，不等于"内容质量合格"
- 文件输入仍只支持 UTF-8 文本类；PDF/扫描件不伪造解析
- `verdict=not-proven`、L4=`not-achieved` 不变；本轮不产生能力分数
- 场景胶囊是交互入口映射，不宣称 bro2 具备生图等未实现能力（点击显示能力状态，不空转）
