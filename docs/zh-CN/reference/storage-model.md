# 存储与记忆模型

**简体中文** | [English](../../en/reference/storage-model.md) | [文档中心](../README.md)

## 为什么分三类记忆

默认 Starter 用三个独立 Source 处理不同的访问模式，再由分层策略把它们组合进每一轮。这是默认组合，不是 Core 的固定分类，也不限制第三方 Source 的形态：

| 问题 | 存放位置 | 原因 |
|---|---|---|
| 下一轮必须直接知道什么？ | Runtime Memory | 极小、直接进入 prompt |
| 哪份设计或流程需要快速完整阅读？ | active Documents | 保留 Markdown 结构，不必做深召回 |
| 哪些历史事实和关系应跨会话存在？ | Memory Spaces | 独立数据库、图关系、按需召回 |
| 长文已不常用但仍需追溯怎么办？ | archived Documents | Mnemon 留索引，冷层保留原文 |

推荐查询梯度：

```text
current request and repository facts
             |
             v
Runtime Memory already in prompt
             |
             v
search active Documents
             |
             v
recall active Memory Spaces
             |
             v
follow an exact cold reference when full text is required
```

## 工作区参与范围

存储范围决定数据保存在哪里；[`excludedWorkspaces`](./configuration.md#按工作区排除记忆) 决定哪些工作区会话参与 Mnemon。排除列表默认为空，对所有存储范围生效，子代理即使改变 cwd 也继承父会话的决策。已有数据和会话历史保持完整。工作台标明排除状态并允许查看；移除排除项后恢复记忆参与。

## 跨 Agent 共享边界

共享不意味着广播对话或文件。多个 Agent 都集成 Mnemon，且能够访问相同存储根与可识别的 Store 时，可以共享 Native 长期事实。三方 Provider 通过自己的 workspace、user、bank、project 或 container 范围共享；Runtime 与 Documents 不会自动进入其他 Agent 的上下文。

哪种共享适合哪个范围，见[选择跨 Agent 共享范围](./configuration.md#选择跨-agent-共享范围)。多进程并发依赖 Provider 自身的一致性保证；离线复制或直接修改本地数据库前，应停止所有使用者，参见[运维指南](../guides/operations.md#备份与恢复)。

## 统一根目录

```text
<storageRoot>/
+-- runtime/
|   +-- memories.json
|   +-- USER.md
|   +-- MEMORY.md
|   +-- archived/                  # 本地归档，仅在没有记忆空间能接收归档时出现
|       +-- MEMORY.md
|       +-- memories.jsonl
+-- documents/
|   +-- index.json
|   +-- active/
|   +-- archived/
+-- skills/                        # 技能管理；不进入 Mnemon Pack
|   +-- ledger.json
|   +-- evals.json
|   +-- trajectories/
|   +-- versions/
|   +-- market/
|   +-- trash/
+-- data/
|   +-- .dsh-memory-bodies.json
|   +-- <memory-space-id>/
|       +-- mnemon.db
+-- state/
    +-- machine.json              # 本机标识与名称，0600，不进入 Mnemon Pack
    +-- tombstones.json           # 本机已导出过的删除记录，不进入 Mnemon Pack
    +-- runtime-index.json        # 上次导出携带的 Runtime 条目，不进入 Mnemon Pack
    +-- review-ledger.json        # 待决策的整理建议，0600，不进入 Mnemon Pack
    +-- idle-review/              # 显式启用的本机会话尝试/冷却水位；不进入 Pack 或同步
    +-- memory-providers.json     # 第三方连接控制面，0600，不进入 Mnemon Pack
    +-- sync-git.json             # Git 同步配置；含 token 时 0600；不进入 Mnemon Pack
    +-- sync/
        +-- git/                  # 同步分支的可丢弃 Git 镜像；不属于任何数据组件
```

`storageScope` 选择的是整个根，而不只是 Mnemon 数据库；每个范围解析到哪个根，见[存储范围](./configuration.md#存储范围)。显式启用的分组件范围开关允许在保持 `MEMORY.md` 按工作区隔离的同时，按需共享全局根：`runtimeUserScope=global` 从全局根读取 `USER.md`，`documentsScope=global` 共享全局项目档案库，`memorySpacesScope=global` 共享全局记忆空间数据库与 Provider 注册表。Mnemon Pack 与 Git 同步仍面向单个所选存储根，不会暗中混入独立的全局根。工作台任务使用查看工作区；对话工具与生命周期使用所属会话的 cwd 和已固定的 View。Host 解析目录时不创建文件，也不修改旧根。

`state/` 下的文件：

- `memory-providers.json` 保存第三方 endpoint、目标 URI、身份和可选凭据；文件权限为 `0600`，Host 只返回已配置字段名，不回传凭据值。
- `sync-git.json` 保存 Git 同步配置：仓库地址、分支、远端目录、提交身份、自动同步间隔（分钟，`autoBackupMinutes`，`0` 为关闭），以及供 HTTPS 远端使用的可选令牌。它遵循同样的 `0600` 权限与脱敏规则，既不属于 Config，也不进入 Mnemon Pack。
- `sync/git` 下的镜像是同步分支的可丢弃 Git 工作树：push 与 pull 都在其中工作，存储根本身永远不会成为 Git 工作树；删除镜像只多一次 fetch，不会丢数据。镜像在自己的 Git 配置里记录它取自哪个仓库（`mnemon.origin`），换成另一个仓库时会重建，因此一个仓库的历史不会进入另一个仓库。
- `sync/last-run.json` 记录上一次同步或合并完成的时间，既让页面在重启后仍能说明，也供自动同步延续上次周期而不从零重新计时。
- `machine.json` 记录每个导出包都会带上的本机标识：生成的 id、默认取自主机名（用户改名后则为新名字）的标签，以及创建时间。
- `tombstones.json` 记录本机已经导出过的删除，`runtime-index.json` 记录上次导出携带的 Runtime 条目；两者一起让合并能区分“本机删除了它”与“本机从来没有过它”，因此旧包不会把删除复活。
- `review-ledger.json` 保存整理建议与留在其上的意见，最新在前，上限 200 条。

`machine.json`、`tombstones.json`、`runtime-index.json` 与 `review-ledger.json` 都不属于任何 Pack 组件，因此都不会同步：机器的身份与审查历史留在产生它的机器上。

<a id="runtime-memory"></a>


`state/idle-review/<sha256(parentSessionId)>.json` 是独立的 Host 版本 1 文件，包含原始会话 ID、安全整数 `attempts` 与 `lastReviewAttemptAt`（毫秒，空状态为 `null`）。根目录来自实际服务父会话的运行时图，与 Source/View 选择和全局 USER.md 选项无关。文件不存在时从空状态开始；JSON 损坏、未知版本、ID/数字非法、超过 16 KiB 或非 ENOENT 读写失败会暂停自动审查。支持的平台上新文件使用 `0600`，目录使用 `0700`。

预约在短暂的同步读取/检查/原子替换临界区中完成，并以每会话独占的 `<hash>.json.lock` 目录保护。共享本机根目录的独立 Host 不会同时重复预约额度；锁冲突立即暂停竞争失败一方的自动审查。不会自动抢占锁。崩溃可能已消耗预约，或遗留废弃锁；修复状态/删除废弃锁前必须停止所有相关 Host，然后继续对话以再次读取状态。此保证基于本机文件系统；网络文件系统必须提供等效的独占建目录与原子替换语义。替换失败保留旧文件。水位和临时文件不进入 Pack 或 Git 同步，不含对话内容或完成重放记录，不自动清理。关闭设置或回滚不会删除文件；手动删除会话文件会重置额度。

## 运行时记忆

### 语义

- `target=user`：身份、角色、长期偏好、习惯、沟通风格和明确协作要求。
- `target=memory`：项目、环境、决策、约定、工具特性和可复用经验。
- `importance=critical|normal|low`：记录的重要性，在模型投影中可见，也用于整理时的保留优先级。
- `branches`（可选，仅 `target=memory`）：限定该条目在每回合 Runtime 快照中投影到的 git 分支名列表；没有分支列表的条目在所有分支可见。

当前不实现 `daily` target。

### 事实源和投影

在单个根内，`runtime/memories.json` 是唯一事实源。启用 `runtimeUserScope=global` 后，有效快照只组合全局事实源中的 `target=user` 条目与所选事实源中的 `target=memory` 条目。两个 JSON 文件和两组 Markdown 投影始终保持完整且不改写；过滤只发生在有效 Runtime controller。每条记录包含：

```text
content
created_at
updated_at
target
importance
branches（可选）
pinned（可选）
```

`branches` 是 `target=memory` 条目的可选 git 分支名列表。没有 `branches`（或为空列表）的条目在所有分支可见。当会话的 workspace 是位于分支 `B` 的 git 工作树时，每回合的 Runtime 快照会隐藏 `branches` 列表不包含 `B` 的 `memory` 条目；非 git 工作区和 detached HEAD 下所有条目都会投影。`USER.md` 条目永远不携带 `branches`。

`USER.md` 和 `MEMORY.md` 是完整事实源的确定性派生文件。每个条目被归一成单行，条目之间使用单独一行的 `§` 分隔；`§` 是保留字符。启动和 prompt 组装时，控制层会从 JSON 修复缺失或被手工修改的投影。分支过滤只作用于 prompt 投影，不作用于这两个文件。

写入时会先将临时文件刷盘，再替换正式文件，最后提交 `memories.json`。首次更改记忆时才在同目录创建 `.memories.recovery.json`。它只保存同一批次的恢复副本，删除或更正记忆时同步更新。它包含私人数据，不属于可分享的 Pack。重新打开健康的记忆库无需重写这些文件。

如果断电导致原文件全为零或只剩前缀，Runtime 会校验恢复副本及本地 Markdown 投影，保留损坏原件为 `memories.json.corrupt-<id>` 后恢复。缺少恢复副本的旧版空库仅在原文件全为零、长度与空库一致且投影为空时自动重建。若数据相互矛盾、版本未知或条目无效，请保留整个 `runtime/` 目录，从可信备份恢复 `memories.json`，再重新启动。不要用 Markdown 覆盖 JSON，Markdown 不含完整的分支和置顶信息。

Runtime Source 在面向模型的快照中，只为含非默认注释的条目添加元数据行：

```text
[importance=critical; created=14d; updated=2d]
偏好简洁回复。
```

`created` 和 `updated` 表示距存储时间戳经过的完整 24 小时天数，在捕获投影时统一计算。不到一天默认为 `0d` 并省略，`importance=normal` 也省略；没有剩余注释时，不生成元数据行。未来时间戳仍显示 `future`，无法解析的时间戳仍显示 `unknown`。用户档案位于全局根时，两个根使用同一个捕获时间。当前回合保持已捕获的天数；下一回合会重新计算，即使存储 revision 没有变化。

面向模型的文本省略 revision 哈希、条目计数和存储配额统计；版本校验仍由 Source 协议承担，管理接口与 UI 保留监控信息。文件边界和所有可见条目（包括低重要性条目）均保留。本次格式调整不做内容分类或延迟召回。

这些行是正文之外的注释。`old_text` / `oldText` 只能匹配正文，不包含元数据行。记录的重要性和时间跨度不会覆盖当前指令。JSON、磁盘 Markdown、正文匹配、条目顺序和存储容量均保持不变。注释计入已有的模型投影字符预算，因此短条目较多时，即使默认 Strategy 也可能截断或省略条目。其指引明确说明快照受预算限制，缺失不代表删除；light-context 可以进一步降低预算。

默认情况下，会话的模型输入保留一组有界的完整 Mnemon View 快照，采用 user 角色的引用数据。在相同授权范围内，内容未变化就复用已有快照，重新打开会话后也一样。Runtime 新增和年龄注释变化只追加，直至再添加一份将超过四份快照或 64 KiB UTF-8 文本。达到这项限制时，旧组会被替换为当前完整快照。当前单份即使超过 64 KiB，也仍然单独完整保留。

默认情况下，Runtime 事实删除或修正，以及权限、Source、工作区、分支或不透明 ReadGrant 变化，会在下一次适用模型请求前触发 checkpoint，即使渲染文本完全相同。Runtime 通过 Source 自有 provenance 提供范围与可见条目摘要；未知或已截断投影按全文保守比较。最新快照代表当前投影状态，缺失仍可能来自过滤或投影预算，不代表存储中已删除。原始快照与替换来源关系保留在 DSH 追加式审计日志中。升级清理只识别本生产者包含完整内置 Runtime 快照信封的旧 `recall` 消息，或带已知固定结构和 SDK 省略号的官方截断；普通召回、指导、用户消息及其他生产者的消息保持原样。清理需要插件处于启用状态，并保留既有固定 View 与委派子 Agent 的租约契约。

启用[可选快照压缩后端](./configuration.md#snapshot-compaction)后，完整快照确认授权和分支可见范围兼容时，运行时记忆更新只追加。后端在摘要输入中排除 Runtime 原始投影，即使最新更正还没追加到会话末尾。其余仍获授权的 Source 片段和普通对话可以正常归入摘要。缺少片段归属的旧格式快照或未通过授权检查的快照不会进入该次摘要。成功压缩后，仍在历史中的旧快照会在下一次适用的模型请求前清理，需要时会恢复当前 View。新增元数据位于会话事件中，Runtime 和 Pack 文件沿用现有格式。

### 固定运行时条目

在运行时页面使用**固定 / 取消固定**。这是人工显式设置，与重要性独立；旧记录缺少 `pinned` 时仍视为未固定。每个目标显示固定条目数和投影占用。预留预算为**每个目标 1,536 字符**，包含固定标签及重要性注解。超过预算的固定操作会直接拒绝，数据不变；取消固定仍可用于恢复导入或手工编辑后超额的集合。

当前可见的 USER 和 MEMORY 固定条目都排在普通条目前。官方分层与通用策略会在现有 View 上限内为其完整正文预留空间，包括限定范围和轻量上下文配置。上限无法容纳固定集合时，组合明确报错，提示取消固定或提高 View 预算。自定义策略需处理 Source 的 `hints.minimumProjectionCharacters`（可使用公开 SDK 的 `reserveMemoryProjection`）；Runtime 会拒绝截断固定内容。显式禁用/排除的来源、分支过滤，以及未开启 Runtime 继承的子 Agent，仍遵循原规则。固定保证已接纳投影中的内容出现，不保证模型服从，也不提升其相对当前指令的权限。

容量维护先保留固定原文，再按重要性装填其他条目；只有未固定的工作记忆会送往 Provider 或本地归档。USER 整理仅将未固定条目交给模型，Host 与 Source 逐字保留固定原文。固定集合与待写入内容无法同时放进硬容量上限时，在模型或 Provider 工作前拒绝操作。通常的 70% 整理目标属于软目标，须让位于固定内容。人工编辑正文保留固定标记，显式删除仍会删除条目。

Pack、同步合并、溢出装填和基于原始元数据的恢复保留可选布尔值。同正文冲突时，较新的显式固定/取消固定决定生效；没有字段的旧副本不能清除本地决定。所有参与写入/同步的安装均需升级到支持固定的版本：旧版本可能丢弃未知字段，不支持固定元数据的降级往返。新版 Source 遇到旧 Host SDK 时会拒绝开启固定或执行固定条目的容量维护，普通未固定用法仍可用。Markdown 仍是纯文本派生文件，不携带固定元数据。

### 操作

- `add` 写入独立新事实，完全相同的内容不会重复添加。
- `replace` 和 `remove` 先在请求的 `target` 内，用规范化后的 `old_text` 匹配完整正文，再替换或移除整个条目。唯一的精确匹配优先，即使其他条目也包含同样的文本。
- 没有完整正文匹配时，仍可用唯一子串定位条目。
- Runtime 会合并正文规范化后相同、目标相同且分支范围相同的旧重复条目。保留最新副本及最近一次显式固定或取消固定的决定。若替换会再次产生同范围的重复条目，操作会被拒绝，并提示如何合并。
- 零命中或有歧义的匹配会被拒绝。不同分支范围内的相同正文仍分别保留。分支标签控制投影，不用于选择写入操作的目标条目。

### 容量

容量整理会按分支范围区分正文相同的条目。每条已固定的记忆都须按原范围保留，移出 Runtime 的条目在本地归档中也会保留原分支范围。

| 目标 | 默认上限 | 维护方式 |
|---|---:|---|
| `USER.md` | 4 KiB | 本地、无工具 worker 保守合并，不进入 Memory Space |
| `MEMORY.md` | 10 KiB | Host 精确归档已提交条目，再确定性装填保留在运行时记忆中的余量；没有能接收它们的记忆空间时，未保留的条目移入 `runtime/archived/` |

两个上限都可以通过 `runtimeMemory.userLimitBytes` 与 `runtimeMemory.memoryLimitBytes` 调整，见 [Runtime Memory 容量与维护预算](./configuration.md#runtime-memory-容量与维护预算)。分层策略下，合法写入超过上限时才触发容量维护；其他策略会直接拒绝该写入。具名工具、通用 Action、后台子 Agent 和 Web 管理共用同一 Host 流程；Web 写入按所选存储范围执行，不要求打开用户会话。归档失败会保留运行时记忆并返回错误。完全没有能接收归档的记忆空间时，Runtime Source 改为在同一把锁内、提交之前，把未保留的条目移入 `runtime/archived/`。底层 Source 独立使用时仍只执行自己的存储操作，自定义 Strategy 不会隐式继承默认归档。

容量按存储正文和条目分隔符的实际 UTF-8 字节计算，不包含仅用于 prompt 的元数据。单条内容最大 8 KiB。当 `add`、`replace` 或 `remove` 遇到容量溢出时，Host 会在任何 Provider 写入前重新检查源 revision。只有一个可写 Memory Space 时完全不调用模型；存在多个空间时，worker 只读取有界路由摘录并返回目标 id，不重写记忆内容。Mnemon Native 先从只读命名空间快照复用完全相同的原文，合并批内相同条目，再按目标空间通过 schema-v1 draft 和 `--no-diff` 各导入一次剩余原文，避免内容相似但不同的事实被跳过或相互覆盖。其他 Provider 继续使用适配器定义的写入语义。Host 要求每个源条目都有一条精确终态回执（跳过的重复项还必须有精确 Recall 证据），随后按重要性和字节预算选择运行时记忆的保留项，并在原 revision fence 下把余量与待处理变更一次提交。Provider 无法与本地文件共享同一事务，因此稍后的 revision 冲突或并发外部写入可能留下已经归档的重复项；现有的运行时记忆条目仍受修订检查保护。

<a id="project-documents"></a>

## 项目档案

### 用途

Documents 保存比单条记忆更完整、又希望快速阅读的项目知识，例如：

- 架构设计和理由；
- 有证据的调查结论；
- 操作流程、发布清单和故障复盘；
- 实现交接与长期维护说明。

用户画像、普通聊天、临时进度、原始大日志和秘密不应进入 Documents。

### 控制面

`documents/index.json` 是元数据事实源，管理 ID、标题、description、状态、文件名、来源路径、session、时间、revision、SHA-256、大小和 Memory Space 引用。Markdown 托管副本带有生成的 frontmatter。

`sourcePaths`：

- 只能指向当前会话工作区内部；
- 只作为来源引用，不会被插件修改；
- 当前实现不要求路径实际存在；
- 不允许指向受管 `documents/` 目录自身。

### 范围

Documents 的物理共享范围由 `storageScope` 决定：

- `workspace` / `workspaces`：通常随项目隔离；
- `global` / `custom`：多个工作区可能共享同一个 `documents/index.json`。

因此“项目档案”表示内容类型，不保证天然按工作区物理隔离。当前会话工作区只约束新写入的 `sourcePaths`。

### 容量与冷热分层

| 项目 | 限制 |
|---|---:|
| 单份正文 | 最大 2 MiB |
| active 总量 | 最大 10 MiB，包含生成后的 frontmatter |
| archived 总量 | 不计 active 上限 |

创建或更新前会计算真实投影大小。空间不足时按 `lastAccessedAt`、再按 `updatedAt` 选择最久未访问的 active 文档；先写入/验证 Mnemon 冷引用，再在 revision 未变化时迁移原文。

默认搜索只覆盖 active。搜索会更新命中文档的 `lastAccessedAt`，因此它对正文只读，但会写索引元数据。

<a id="memory-spaces"></a>

<a id="记忆体"></a>

## 记忆空间

记忆空间是长期记忆的统一语义与路由单位，具体数据面由 Provider 决定：

```text
id            Host 生成或沿用已发现的 Mnemon Store 名
name          人类可读名称
description   路由边界：什么属于这里、何时召回
active        是否参与 DSH 读取与路由
provider      mnemon-native 或已登记的三方引擎
location      本地 Store/CLI 作用域，或远程 endpoint + Provider 作用域
```

### 读写边界

- Mnemon 原生层在初始化后至少保留一个 Store，并通过 `<storageRoot>/active` 选择一个默认 Store；普通 Mnemon Agent 仍按这套单 Store 语义工作。
- dsh-mnemon 的激活状态是独立控制面：任意 0..N 个记忆空间可以激活，全部未激活也不会改变 Mnemon 默认 Store 或远程数据。
- 召回与浏览只使用已激活记忆空间；图谱、实体、关联、链接和删除由 Provider 能力决定。
- 指定未激活记忆空间进行读取会被拒绝。
- 写入可以选择任何支持 `remember` 的已登记记忆空间；回执会反映 Provider 的精确写入或异步提炼语义。
- 对未激活目标写入成功后，插件自动激活它。
- 没有显式目标且激活数量不是 1 时，确定性服务要求调用方先选择目标。

### 创建、发现和合并

- 未初始化的空根可以保持零 Store；第一次显式创建记忆空间时使用 Mnemon 原生 `default` ID，名称与路由说明仍由用户决定，后续创建使用 Host 生成的 UUID。
- 初始化后不能删除最后一个原生 Store，但可以将最后一个记忆空间设为未激活。删除 Mnemon 默认 Store 时，插件会先切换到另一个现存 Store。
- 既有 `<storageRoot>/data/<store>/mnemon.db` 会被发现并登记，不移动数据库。
- 合并通过 Mnemon import 把来源内容导入目标；来源数据库保留，默认只将来源设为未激活。
- Pack 替换不能把已初始化的 Store 集合清空；替换后若原默认 Store 已不存在，插件会选择一个现存 Store 修复原生默认指针。
- `forget` 是按精确 ID 的软删除，不等于删除数据库文件。
- 用户可在既有“创建记忆空间”弹窗选择 Mnemon Native 或任意已登记三方引擎，也可在智能模式中显式加入已配置候选；断开只删除本地连接登记，不删除 Provider 数据。
- 智能 placement 的允许列表、数据边界与必需能力是 Host 强制规则；软偏好与 Prompt 只用于多个合格候选之间的语义选择，不能绕过硬规则。决策回执与记忆空间元数据一起保存。
- 合并仍只适用于 Mnemon Native。图谱、关系、浏览、精确/异步写入以及硬/软/不支持删除都以各 Provider 声明能力为准；UI 与 Agent 不会假装补齐缺失行为。见 [Provider 能力矩阵](../guides/memory-providers.md)。

### 跨 Agent 可见性

`mnemon.db` 是 Mnemon 原生数据面，不是 dsh-mnemon 私有格式。其他 Mnemon-enabled Agent 在使用同一个 `storageRoot` 和 Store 时，可以访问同一份长期记忆。dsh-mnemon 也会发现磁盘上兼容的 Store；其 DSH 专有名称、说明和激活状态仍由 `.dsh-memory-bodies.json` 管理。

三方可见性由各自 Provider 作用域决定，例如服务与 URI、workspace/peers、bank、project/user、知识目录或 container。任何 Provider 的共享都不延伸到 `runtime/` 或 `documents/`；不能把“共享第三层记忆”表述为自动共享完整 DSH 上下文。

## 技能管理

技能管理管理的是 DSH 本来就会读取的文件，它从不进入回合的 View。技能本身留在 DSH 的技能目录里——`<project>/.dsh/skills`、`<project>/.agents/skills`、`$DSH_HOME/skills`（`~/.dsh/skills`）和 `$DSH_AGENTS_HOME/skills`（`~/.agents/skills`）——每次写入都以文件的 SHA-256 为准。技能管理为它们保存的内容放在存储根目录的 `skills/` 文件夹中：

| 路径 | 内容 | 保留 |
|---|---|---|
| `ledger.json` | 建议、草案、复盘日志、记录对话的摘要、版本索引和市场安装记录 | 最近 200 条复盘、60 份草案 |
| `evals.json` | 测试用例与回测记录 | 每个技能 40 个用例、20 次回测 |
| `trajectories/<id>.json` | 一段记录下来的对话：编号步骤及复盘在其上的标注，机密已替换 | 最近 100 段；置顶的、被建议或用例引用的最后清理 |
| `versions/<skill>/<id>.md` | 每个旧版本的 `SKILL.md`，用于对比和恢复 | 每个技能 30 个 |
| `market/registries.json`、`market/cache/<id>.json` | 市场里添加的来源，以及每个来源最近一次发布的列表 | 直到移除；六小时后刷新 |
| `trash/` | 被删除、或被更新与恢复替换下来的技能文件夹 | 直到手动删除 |

该文件夹在存储锁内以原子替换方式写入，和其他 Source 一样跟随存储范围。它不属于 Mnemon Pack，因此 ZIP 备份和 Git 同步都不包含它；技能本身就是各技能目录里的普通文件。它的设置属于配置，保存在 `mnemon` 条目的 `skills` 下，见[技能管理设置](./configuration.md#技能管理设置)。

改进建议和草案在版本 1 的 `ledger.json` 中新增可选 `origin`：技能文件的绝对 `path`，以及项目技能所属的 `workspace`。本地路径来自 Source 目录，不接受模型或浏览器传入的来源。旧项目记录在所引用的准确复盘轨迹能确定唯一工作区时恢复来源；无法确定时保留正文并显示恢复步骤。读取不会重写账本，也不移动技能文件。旧版本能读取新增字段，但不执行来源绑定，因此降级会恢复原来的跨工作区限制。人工管理继续要求确认和版本检查，这些元数据不授予模型 View 访问权。

## 四类关系

Mnemon Native 保留 `temporal`、`semantic`、`causal` 和 `entity` 关系；Hindsight 投影 Provider 图谱，Holographic 生成本地实体/语义关系。没有图谱边的 Provider 只贡献有界无边节点，适配器不会伪造关系。记忆空间页会按能力隐藏不适用的关联、链接、浏览与遗忘动作。

## 数据权威表

| 数据 | 权威源 | 派生/缓存 |
|---|---|---|
| 运行时记忆 | `runtime/memories.json` | `USER.md`、`MEMORY.md` |
| Documents | `documents/index.json` + 托管 Markdown | excerpt、搜索排序、状态聚合 |
| Mnemon Native 目录 | `data/.dsh-memory-bodies.json` + 磁盘 Store | Web 状态聚合 |
| 第三方 Provider 连接 | `state/memory-providers.json` | 脱敏的 Provider 能力与状态 |
| Git 同步配置 | `state/sync-git.json` | `state/sync/git` 镜像与所配置的远端分支 |
| 机器标识 | `state/machine.json`：id、名称与 `labelSource`（`hostname` 跟随主机名，`custom` 为手动填写） | 导出包与同步状态中的 `machine` 字段 |
| 跨机删除 | `state/tombstones.json` | `state/runtime-index.json`，后续导出以它作为比对基准 |
| 整理建议 | `state/review-ledger.json` | 审查卡片；被接受的建议作用于各 Source，而不是账本本身 |
| 技能 | DSH 技能目录中的 `SKILL.md` 文件夹 | 技能管理页面展示的目录；`skills/` 中的版本、安装记录与市场缓存 |
| 技能进化 | `skills/ledger.json`、`skills/evals.json`、`skills/trajectories/` | “进化”上的计数、状态卡片与回合下方的提示行 |
| 长期记忆 | Mnemon `mnemon.db` 或远程 Provider | 图谱投影、跨 Provider 排名融合 |
| 审查配额与冷却水位 | 默认在 Host 进程内存中；启用持久化时存入 `state/idle-review/` | 状态页快照；不进入 Pack 或同步 |
