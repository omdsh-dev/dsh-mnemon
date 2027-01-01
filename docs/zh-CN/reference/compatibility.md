# 兼容性与升级

**简体中文** | [English](../../en/reference/compatibility.md) | [文档中心](../README.md)

Starter 固定经过测试的官方插件组合。下表记录验证范围，不承诺所有上游版本或账号配置都已验证。

| 组件 | 基线 | 已验证的范围 |
|---|---|---|
| DSH 0.4.x 预览 CI 宿主 | `0.4.0-alpha.1`、`0.4.0-rc.1`、`0.4.0-rc.2`、`0.4.1-alpha.1`、`0.4.1-alpha.2` | 在 Node 24 上验证宿主回归、打包安装、Headless 及 Web 标准和 PTC 会话。 |
| DSH 0.3.0 RC5 | `0.3.0-rc.5` | 在 Node 24 上运行已安装宿主回归。 |
| DSH 0.3.0 预览 CI 宿主 | `0.3.0-alpha.1`、`0.3.0-rc.4` | 已在 Node 24 上验证已安装宿主回归、打包 Starter 激活、Headless、Web（standard 与 PTC）及实时 WebUI。DSH 0.3.0 要求 Node `^24.22.3 \|\| >=26.13.1`。 |
| DSH 0.2.2 CI 宿主 | `0.2.2-rc.1`、`0.2.2-rc.2`、`0.2.2-rc.5` | 已安装宿主测试使用 Node 24.22.2，DSH 0.2.2 要求 Node >=24.9.0。 |
| DSH 0.2.2 发布验收 | `0.2.2-rc.3`、`0.2.2-rc.4` | v0.5.48 在两版验证了 Web 安装、升级和数据保留，并在 rc.4 上运行了已安装宿主回归测试。 |
| 单独检查的 DSH 源码快照 | `fcc0ad462172522aaf5c93a7b2e01f6b9f0b0159` | 使用未经修改的源码构建，在 Node 24 上单独验证完整测试与真实模型 WebUI 任务。只代表这一 master commit，不代表所有源码构建或 alpha。 |
| DSH 开发基线 | `0.2.1-rc.5` | 保持锁定的开发依赖，并在 Node 22.19 的已安装宿主 CI 中验证。 |
| DSH 早期受支持宿主 | `0.2.0-rc.2`, `0.2.1-rc.3` | CI 在这些已安装包上运行全部根测试。版本差异见 [DSH 0.2.0 与 0.2.1](#dsh-020-与-021)；支持范围仍包含 0.2.1-rc.1 和 rc.2。 |
| Node.js | `22.19`、`24` | 分别用于源码 CI 与打包制品 CI；开发要求 `^22.19.0 \|\| >=24.11.0` |
| Node.js 20 | 仅公开包入口导入 | 不代表 DSH Host 能在 Node 20 运行 |
| Mnemon Native CLI | `0.2.9`（Windows 建议 `0.2.15+`；嵌入模型检测要求 `0.2.13+`） | 用真实 CLI 和临时数据执行可选测试，CLI 单独安装。旧版的其他命令仍可使用，但“测试状态”会提示升级，因为旧版可用性字段只证明 Provider 可达；部分 Windows 环境下的 `0.2.9` 原生二进制会在启动时以 `0xC0000005`（`3221225477`）崩溃，请使用 `npm install -g @mnemon-dev/mnemon@latest` 或 `pnpm add -g @mnemon-dev/mnemon@latest` 升级 |
| 三方 Provider | 适配契约与夹具 | 不代表真实云账号一致性或上游服务可用性已验证 |

使用 DSH 0.2.2 时，请选择上表列出的官方 RC。早期 0.2.x alpha 仍不受支持。安装前请对照表格确认预发布版本的验证范围。

DSH 0.2.1-rc.3 及之后的目标版本会联网获取官方 API Key 的模型目录。任务 Agent 模型选择列表为该 Provider 保留最多六秒，覆盖 DSH 默认的五秒请求预算；其他 Provider 仍为三秒。此调整仅影响目录加载，不改变模型选择、推理超时或已保存配置。

清单允许安装 `>=0.2.0-rc.2 <0.2.1-0 || >=0.2.1-rc.1 <0.3.0-0 || >=0.3.0-alpha.1 <0.4.0-0 || 0.4.0-alpha.1 || 0.4.0-rc.1 || 0.4.0-rc.2 || 0.4.1-alpha.1 || 0.4.1-alpha.2`。DSH 0.2.1 及之后版本单独从 Starter 的 `engines.dsh` 读取这个范围；DSH 0.2.0 从 Starter 的可选 DSH peer（`dsh-app-boot` 与 `dsh-typert-protocol`）读取 `0.2.x` 范围（`>=0.2.0-rc.2 <0.2.1-0 || >=0.2.1-rc.1 <0.3.0-0`），避免独立 `0.2.x` 插件在 npm 10 下拉入 `0.3.0` 的 Cordis 4.2 peer。DSH 在安装插件前，以及每次启动 profile 时，都会用自身版本检查这个范围，预发布版本也参与比较；不包含当前 DSH 的版本会被拒绝安装或停用。`tests/dsh-host-compatibility.spec.ts` 对全部 19 个包的清单执行 DSH 自己的检查，既覆盖受支持的版本，也覆盖已不再支持的版本，并校验全部客户端插件包对 React 18/19 的 peer 声明。五个 Strategy 包使用新的扩展 SDK，要求 `dsh-mnemon ^0.5.17`；Documents Source 要求 `^0.5.40`，以使用执行内创建记录；Memory Spaces 与 Runtime 要求 `^0.5.19`，Skills 要求 `^0.5.37`；Provider 则依赖记忆空间 Source。自 dsh-mnemon 1.0.0 起，上述范围均同时接受 `^1.0.0`，Mneko Source 为 `^0.5.70 || ^1.0.0`。

官方 DSH 0.2.2-rc.1 将工具执行拆为独立的 native/PTC executor 插件，并将 `tools.execute()` 改为批量 API。Mnemon 根据已发布的 `setExecutor()` 能力提交一次关联调用，只接受调用 ID 匹配的最终结果。Host 仍负责 guard、执行前后策略及 PTC 调度。自动准入还依赖 [#541](https://github.com/omdsh-dev/dsh-mnemon/issues/541) 的轮内审计修复；[#542](https://github.com/omdsh-dev/dsh-mnemon/issues/542) 的 View 缺失问题独立修复。本次兼容适配使用已发布 npm 包和隔离的合成 profile，不修改 DSH 源码、存储格式或支持版本范围。

Source 工具激活使用受支持的 0.2.0/0.2.1 Host 已发布的 `tools.register()` disposer 与作用域 `tools.get()` 契约。DSH 应用 `restrict()` 前，子 Agent 允许列表会剔除未注册的可选工具。首次通过 Loader 启动时，命名工具族在 `Loader.await()` 就绪后按原有目录顺序发布；后续恢复会追加工具族，不重新注册仍在运行的工具。DSH 默认独立排序请求中的工具 schema。Source 配置事务保留原有工具目录，直到发布最终提交状态。存储格式、Provider 契约和既有 View 授权检查保持不变。

<a id="首次安装时的宿主行为"></a>

Git 同步保留原有设置与载荷格式。保存的默认提交者组合现在优先使用镜像中的 Git 身份，缺失时才使用占位值；其他自定义组合仍然优先。重试作者被拒绝的同步时，只从当前记忆重建镜像中未发布的提交，已发布历史保持不变。回滚到 0.5.38 或更早版本时，选择**本机 Git**（作者字段留空）或**自定义**以保留真实身份；这些版本会按默认组合的字面值提交。见 [Git 仓库同步](../guides/operations.md#git-仓库同步)。

第一次安装？DSH 如何选择安装源、安装结果卡片为什么显示软件包的英文简介，见[安装与启动](../guides/installation.md#3-安装并启用-dsh-mnemon)；发布不足 24 小时的版本为什么会装成较早的版本，见[常见问题](../guides/installation.md#常见问题)。

<a id="更早的-dsh"></a>

**更早的 DSH。** 升级宿主之前，请继续使用支持你的 DSH 的 dsh-mnemon 版本：

| DSH | dsh-mnemon |
|---|---|
| `0.1.7-rc.2`、`0.2.0-rc.1`、`0.2.1-alpha.2` | `0.5.30` |
| `0.2.1-alpha.3` 及之后的 alpha | 没有完全可用的版本：在 0.5.30 中记忆子 Agent 与**检查版本 → 更新**都会失败。请把 DSH 升级到 `0.2.1-rc.2` 或更新版本 |
| `0.1.5-rc.1` 至 `0.1.7-alpha.1` | `0.5.16` |

这些宿主需要的内容保留在[旧版 DSH 宿主](#旧版-dsh-宿主)。各版本如何验证，以及仅保留为历史证据的较早 Headless 和 WebUI 记录，见[验证与证据](#验证与证据)。

### DSH 0.4.1-alpha.1 和 0.4.1-alpha.2

升级 DSH 前，请先将 Mnemon 更新到支持目标 DSH 预览版的版本。可在 Starter 的 `engines.dsh` 中确认。如果 DSH 已停用插件，请在插件页更新并重新启用 Starter，再重启 DSH。原有数据和设置无需迁移。

这两个预览版的 Headless 默认使用 PTC。Mnemon 沿用会话的工具模式和权限。会话在空闲复盘期间结束时，Mnemon 将 Cordis 上下文销毁视为取消，并保留已完成写入的回执。

在使用逐条审查记录的 Auto 模式下，Mnemon 用短标记替换退役的记忆快照，标记不含记忆内容，也不会在对话中显示。升级后在原会话发起下一轮对话，仍在当前上下文中的旧空标记会被替换，保留原始日志。如果已压缩的旧记录仍触发 `MISSING_TRANSCRIPT_EVENT`，请新建会话并保持 Auto 开启，再重试原操作。

### DSH 0.4.0 候选版本与 0.4.0-alpha.1

建议先更新 Mnemon，再将 DSH 升级至 RC1 或 RC2。使用 RC2 时，请选择 `engines.dsh` 包含 `0.4.0-rc.2` 的 Starter。如果已升级 DSH 且插件被停用，请在插件页更新并启用 Starter，再重启 DSH。运行时记忆、项目档案和记忆空间沿用原有数据目录，无需迁移。

Mnemon 按当前会话的工具权限提供 PTC 记忆读写、委派和自动复盘。子任务通过 `mnemon_subagent_result` 提交结果，由 Mnemon 校验。新版宿主通过 `agent/request-finish` 通知请求失败，旧版继续使用 `agent/request-error`。正常完成或取消的请求不会触发重试。

### DSH 0.3.0-rc.4

如果升级宿主后记忆页一直显示「Mnemon 尚未就绪」，但 Agent 仍能使用记忆工具，请更新 Starter 并重启宿主。已有配置目录可能仍在加载旧版 Typert 协议包。Mnemon 在注册远程服务时同时提供新旧两种 Cordis 根上下文访问方式，保留页面接口、远程读取和原有的写权限设置。无需手动删除依赖或重建记忆库。

### 已发布的 DSH 0.3.0-alpha.1

DSH `0.3.0-alpha.1` 将 Web 与桌面端客户端运行时升级为 React 19，用 `readonly continuable = true` 替代 `SubagentProvider.prepareContinuable()`，将无效工具调用参数 JSON 的错误码扩展为 `INVALID_TOOL_ARGUMENTS` 并返回通用的子 Agent 失败诊断包装，将子 Agent 初始任务改为 `agent-message` 中继消息，将工具执行迁至 `setRoot()` 根注册表与 `ToolCallParent` 对象，并将 `Tooltip` 悬停触发切换为指针事件。

Mnemon 在不降低任何能力且完整保留对 DSH `0.2.2-rc.5` 及更早受支持 `0.2.x` 宿主兼容的前提下，完成了以下适配：

- **安装准入与 React 18/19 双版本客户端。** `engines.dsh` 在保留 `0.2.x` 的同时纳入 `>=0.3.0-alpha.1 <0.4.0-0`，供 DSH 0.2.0 读取的可选 DSH peer 保持 `0.2.x` 范围以兼容 npm 10 独立插件解析；所有客户端插件包声明 `react`（及按需 `react-dom`）peer 为 `^18.2.0 || ^19.0.0`。`MnemonTooltip` 优先读取 React 19 的 `props.ref` 以避免触发已弃用的 `element.ref` getter，同时保留 React 18 ref 转发，并对指针事件与鼠标事件均执行裁剪检测。
- **记忆子 Agent 与失败诊断。** 本地可续接子 Agent 组合同时识别 `provider.continuable === true`（0.3.0）与 `prepareContinuable`（0.2.x）。`mnemon_subagent_result` 参数 JSON 异常重试与技能草稿诊断同时识别 `INVALID_TOOL_ARGUMENTS` 与 `MALFORMED_RESPONSE`，并在 DSH 0.3.0 的通用 `Subagent failure (code: ...)` 包装之上提取脱敏后的 `turn/end` 错误详情（无详细消息时仍保留 HTTP 状态码）。
- **孤儿运行清理与旧任务识别。** 启动归档与旧记忆任务续接同时识别 DSH 0.3.0 的 `agent-message` 中继首条提示与 DSH 0.2.x 的 `user` 提示形态，并继续保护任何存在用户后续消息的运行或任务。
- **工具注册表与 PTC 守卫。** `AutomaticReviewAdmission` 在根工具注册表宿主上构造 `ToolCallParent`（`{ token }`）进行守卫检查，在旧宿主上保留原有 symbol token。

既有记忆存储、配置与 Provider 格式均保持不变；在 `0.2.2-rc.5` 与 `0.3.0-alpha.1` 上均无功能降级。

### 已发布的 DSH 0.2.2 RC5

当宿主管理子 Agent 归属时，自动 `spawn` 空闲复盘会通过 DSH 托管的子 Agent 执行，由标题为 `Mnemon · Idle review` 的空白任务会话承载。复盘运行时隐藏在主侧栏和原对话的子 Agent 列表之外。空白任务会话不发出模型请求。完成后，DSH 归档保留任务历史。启动时 Mnemon 会核对会话日志，再补归档遗留在「未分组」的静默自动复盘记录（含托管子会话与未登记子代理前的空白空壳），以及宿主中途重启或崩溃遗留的中断/无父会话 `mnemon-run-v1-*` 子会话与未完成 `mnemon-task-v1-*` 空壳。已完成的手动恢复任务，以及已固定、分组、正在使用、改名或被用户继续的会话会保留。 [Issue #687](https://github.com/omdsh-dev/dsh-mnemon/issues/687)、[Issue #763](https://github.com/omdsh-dev/dsh-mnemon/issues/763)

### 已发布的 DSH 0.2.2 RC2

RC2 使用此前已为 master 快照适配的 activation 所有权契约：Subagent 的 `rootOf()` 与扁平 activation 请求替代 registry 所有权方法。现有 Mnemon 适配器保留独立任务、受守卫约束的 spawn/fork 与用户主动续接。独立任务会话可能通过 ACP 或宿主 UI 被发现，这是此前已说明的任务可见性取舍，并非关闭记忆能力。RC2 测试使用实际发布宿主验证这些路径。

RC2 会在 Chat 中展示 developer 上下文注入。Mnemon 通过公开的会话登记接口，仅接管自己产生的空 `memory-snapshot-retired` developer 消息，避免内部退役标记变成空卡片。普通记忆快照、召回、指令、非空消息与其他来源仍按宿主规则显示。审计事件与模型投影保持不变，包括用于复用 KV Cache 的快照优先追加策略。历史会话使用同一显示过滤器，不改写已保存事件；旧宿主按能力可选加载，客户端插件卸载时一并撤销。

### 已发布的 DSH 0.2.2 RC1 与 issue #554

官方发布的 `@deepseek-ai/dsh@0.2.2-rc.1` 仍提供 `agents.roots()`、`agents.isOwnedBy()`、Provider 枚举、嵌套的 activation 请求及隐藏独立任务 Agent 的能力。官方 RC 继续使用这些路径。源码构建可能显示相同版本号，却提供不同契约；#554 最初报告的是 `8bd073392eef6f54e921a093b95076248eb08cbb`。

master commit `fcc0ad462172522aaf5c93a7b2e01f6b9f0b0159` 改为由 Subagent 管理子 Agent 归属，提供 `rootOf()` 和扁平 activation 请求，并移除了公开的隐藏独立根 Agent 路径。Mnemon 按能力适配，在首个模型步骤前预留并校验子 Agent，独立任务改用普通根 Agent。**该 Host 的 ACP 列表可发现已完成的内部任务根**，标题为 `Mnemon · …`。标准 WebUI 会隐藏列表元数据标记为尚未开始对话轮次、且不是当前打开项的任务根；本次真实侧栏仍只显示用户会话。其他客户端、主动打开记录或列表元数据缺失时仍可能显示，不能保证始终静默。任务不会占用当前对话。完成的记录在重启后仍能识别。查看历史或收到 Agent 自动消息不会恢复记忆权限；用户直接发送新消息，则在同一历史中开启新的记忆轮次，按当前工作区、Source、Memory Space 和写入策略执行，原任务结果保持结束。续办的完成通知不会唤醒旧父会话继续执行旧请求。浏览已有记忆、直接检索等不启动 Agent 的读取不会创建任务会话。

标准 Provider 的 `providerName` 从公开的、已解析的插件配置中发现，覆盖先于 Mnemon 加载以及重载后的 Provider。第三方子 Agent Provider 如果把注册名隐藏在代码中，可在 Mnemon 插件配置中填写可选的 `subagentProviderNames: [my-local-provider]`。这些名称只作为候选，仍需通过实时注册状态、隔离与能力检查；`spawn` 优先级及显式选择 `fork` 审查的语义保留。此项控制子 Agent 执行，与 Memory Space Provider 选择无关。

这一固定 master 快照不改变官方 RC 支持边界，也不恢复 alpha 支持。对上游显式后台任务 API 的诉求见 [dsh-external/issues#681](https://github.com/dsh-external/issues/issues/681)。

既有任务入口保持可用：独立 Skills 任务、证据回答与保存到记忆、Runtime 维护、Document 创建与归档、Provider 放置及记忆空间元数据整理。真实宿主回归覆盖独立任务成功执行、Document 原文与归档索引保留、按 Host 区分的 ACP 任务可见性、spawn/fork 工具守卫、取消清理，以及组合失败时在首次模型请求前拒绝。既有存储数据和已保存配置保持兼容，支持版本范围不变，没有为兼容 RC 关闭功能。

已安装 RC 和打包 Starter 使用宿主自己的依赖。测试从同一安装解析 Loader，并观察其实际持久化方法。历史会话检查保留合法旧 descriptor，同时尊重宿主公开的校验器。

## 升级默认安装

1. 导出 Mnemon Pack；需要保留 Provider 连接时，按[运维指南](../guides/operations.md#备份与恢复)保护额外备份。
2. 在每个使用它的 DSH Profile 中升级 `dsh-mnemon`，可以用**检查版本 → 更新**，也可以用[安装与启动中的命令](../guides/installation.md#更新与卸载)。Starter 安装精确的插件版本；不要单独更新其子包后，就假定混合组合已经验证。同时要换用另一个 DSH 版本时，请按[升级顺序](#升级顺序)操作。
3. 安装新包代码后重启 DSH。检查“记忆系统 → 状态”，再读取一条已有 Runtime、档案及已激活记忆空间。
4. 写入前确认存储范围。切换范围只是选择另一份数据权威，不会迁移数据。

### 升级顺序

先在现有 DSH 中更新 dsh-mnemon，再升级 DSH。在 DSH 0.1.7-rc.2 上，先把 dsh-mnemon 更新到 0.5.30（`dsh plugin --profile web add dsh-mnemon@0.5.30`），然后安装 DSH 0.2.0-rc.2 或 0.2.1-rc.2，再更新一次 dsh-mnemon。若先升级了 DSH，DSH 0.2 会停用 0.5.19 之前的版本，记忆数据不受影响，更新插件后即可恢复；在 DSH 0.2.1 上，0.5.30 及更早的版本仍会运行，但记忆子 Agent 与**检查版本 → 更新**都会失败，直到更新为止。不要用 `allow-version` 为不受支持的版本放行。

在 DSH 0.2.1 上，dsh-mnemon 0.5.30 及更早版本的**检查版本 → 更新**会停在 `already-installed`。请退出 DSH，运行 `dsh plugin --profile web add dsh-mnemon@<版本>`，再启动 DSH。命令行不管理桌面版的 `desktop` profile：在桌面版中，请在插件页**卸载** dsh-mnemon，再通过**添加插件**以 `dsh-mnemon@<版本>` 重新安装，然后完全退出并重新打开应用。记忆数据与设置都会保留。之后的更新照常通过**检查版本**完成。

### 从 v0.4 升级

v0.5 保留默认 v0.4 的存储、配置与侧栏工作流。可选的会话标签页入口（`builtin`）使用同一组 Source 页面，旧 `buildin` 拼写会规范化。通用策略与三个记忆增强默认关闭。插件页中的记忆组合负责列出、开关和配置已安装的组件；没有单独的 View 页。

### 独立插件

独立插件作者使用声明的 peer 范围与公开出口；旧的私有控制器导入不属于受支持的升级表面。自定义组合需要独立于 Starter 验证，参见[插件开发](../development/extensions.md)与 [v0.5.0 发布页](https://github.com/omdsh-dev/dsh-mnemon/releases/tag/v0.5.0)。

<a id="dsh-02"></a>

在支持子 Agent 命名的 Host（包括 DSH 0.2.2-rc.2）上，记忆工作 Agent 使用 `mnemon-write-<后缀>`、`mnemon-answer-<后缀>` 等目录名称。后缀区分重复或并发任务，不包含记忆正文。原有标签、任务隔离和完成行为保持不变，旧版 Host 保留其原有命名。此改动改善辨识度，不减少模型调用次数或费用。


## DSH 0.2.0 与 0.2.1

dsh-mnemon 在两个版本上运行方式相同，使用同一份记忆数据。

“本回合记忆”以稳定 ID 注册到 DSH 的 `conversation.chat.turnTail` list 插槽，并在读取或展示活动前检查回合是否已完成。侧栏入口与**插件 → DSH Mnemon**页面跟随 DSH 公开的默认／主会话 binding；会话标签页入口和 Better Sidebar 保留显式所属会话。DSH 将动态设置保存在 profile Config 中，并在“插件”中每个插件的页面编辑其配置；Mnemon 的配置页通过它写入。记忆数据和 Provider 格式不变。

两者不同的地方，dsh-mnemon 走各自提供的路径：

- **记忆子 Agent。** DSH 0.2.0 用一次性的 `subagents.start` 启动子 Agent，它的 spawn 与 fork provider 从启动请求中接受子 Agent 的指令和工具过滤。DSH 0.2.1 把所有子 Agent 都作为托管 activation 启动（`startActivation`，[#356](https://github.com/omdsh-dev/dsh-mnemon/issues/356)），两者都不再接受：子 Agent 要么沿用父 Agent 的工具与指令，要么使用为它指定的 Agent 预设。在 DSH 0.2.1 上，dsh-mnemon 以 caller 方式交付每个记忆子 Agent 的结果，所以结果回到 Mnemon，对话不会收到完成通知；并在 DSH 发布子 Agent 时、它的第一步之前，也在其他插件看到它之前，把它的指令和工具清单注册在它自己的作用域里。无论哪个版本，子 Agent 都只看到记忆工具和结果工具。这涵盖存入记忆、`mnemon_remember` 等记忆空间写入、USER.md 压缩、工作记忆归档、空闲审查、项目档案归档以及 Git 同步的核对审查。在 DSH 0.2.1 上，只有由 DSH 在本进程中创建子 Agent 的 provider（例如它的 spawn 与 fork）才会这样使用；其他 provider 在启动前就被拒绝，所以记忆任务不会带着对话的工具运行。
- **DSH 0.2.1 上可续接的记忆任务。** 在那里所有本地子 Agent 都可以续接：
  - 在对话之下启动的子 Agent，例如委派写入或空闲审查，会以“可继续”出现在对话的子 Agent 列表中。之后模型发来的消息，或你在该列表中发给它的消息，会在 Mnemon 的委派之外续接它，并带着对话自己的工具和指令。任务结束后，自动续接仍不能使用记忆工具（[#387](https://github.com/omdsh-dev/dsh-mnemon/issues/387)）；你直接发送新的消息则可按当前配置继续读写，原任务的结果回调不会恢复。重启后若 Host 提示父会话不在线或暂时无法发送，请先打开父会话，再进入子会话；
  - 它运行期间会占用对话的一个子 Agent 名额（`maxActiveSubagents`，默认 8 个）。名额用满时，记忆任务会因 `subagent limit reached` 失败。

  在 DSH 0.2.0 上，记忆任务无法续接。
- **工作目录。** 每一步之前，如果当前目录已不存在，DSH 0.2.1 会把 Agent 退回会话的原始目录；原始目录也不存在时就停止该 Agent。因此工作区文件夹被删除或移动后，该工作区的后台记忆任务仍然以这个工作区为准（它操作的正是这个工作区的记忆），并在第一个仍存在的工作区或 DSH 的启动目录中运行。DSH 0.2.0 不为每个会话保存工作目录。
- **检查版本 → 更新。** DSH 0.2.0 用自己的安装器安装新版本。开启热重载时，DSH 0.2.1 不再覆盖安装 profile 中已有的插件：要换成另一个版本，只能先移除再安装，这会让 dsh-mnemon 在更新自己时中途停止，安装失败还会让 profile 失去它。因此在 DSH 0.2.1 上，dsh-mnemon 对新版本运行 DSH 自己的 `dsh plugin add`（[更新如何进行](../guides/operations.md#版本检查与更新)）：它持有 profile 的锁，使用 DSH 启动时的包管理器，并在安装任何东西之前拒绝与当前 DSH 不兼容的版本。DSH 没有提供这个命令时，错误信息会给出应在 DSH 停止时运行的 `dsh plugin` 命令。两个版本上更新都在重启后生效。dsh-mnemon 0.5.30 及更早版本在 DSH 0.2.1 上会停在 `DSH could not install dsh-mnemon@<版本>: already-installed`；请按[升级顺序](#升级顺序)中的方法更新一次。
- **不兼容的版本。** DSH 以不兼容为由拒绝更新时，错误信息会写明该版本的要求：DSH 0.2.1 报告版本的 requirements，显示为 `requires DSH ^0.3.0`；DSH 0.2.0 报告它的 peer，显示为 `requires @deepseek-ai/dsh ^0.3.0`。
- **插件页。** DSH 0.2.0 会把 Starter 的分组行列为已关闭的组件，见 [DSH 0.2.0 上的 bundle 组件列表](#dsh-020-上的-bundle-组件列表)。DSH 0.2.1 只列出各组件。

这些路径在代码中的位置，以及 DSH 0.2.0 一侧何时可以移除，与其他兼容代码一起列在[兼容登记表](../development/compatibility-register.md)中。

## 桌面版窗口

DSH 桌面版窗口从应用自己的 `dsh-app://app/` 地址加载，而不是回环地址。应用自己提供的页面（非 `http:` / `https:` 地址）使用 Mnemon 的本地通道；只有 DSH 为页面声明了不持有 Host 的传输方式时，才按远程页面处理。DSH 桌面版声明 `ownsHost: true`。从其他设备打开的页面继续经 API Gateway、默认只读，并在记忆系统与插件设置中写明需要 `remoteAccess: trusted-host` 与重启 DSH。本地通道与 `/api` 使用 DSH 相同的 Host/Origin 校验与浏览器会话认证。0.5.18 及更早版本在桌面窗口中显示的只读状态见 [DSH 0.1.7 上的桌面版窗口](#dsh-017-上的桌面版窗口)。

## 安装后直接启用 Starter

Desktop generation 目录和 pnpm 安装可能只在 profile 中暴露 `dsh-mnemon` 根包，最早见于 DSH `0.1.7-rc.2`。各组件已在它的依赖树中安装，但如果宿主启动时未选中该 bundle，首次启用仍可能使用启动时的包解析表，导致 Runtime、Documents、Memory Spaces 和默认 Strategy 抛出 `ERR_MODULE_NOT_FOUND`。

Starter 的组件组 `mnemon-bundle`（模块 `dsh-mnemon/bundle`）先准备依赖解析，再用 DSH 自己的 `cordis:group` 挂载子组件。它调用宿主公开的包解析服务，保留其他 bundle 启动时的依赖路径，并由宿主拒绝不兼容的模块重绑定；不平铺组件包、不改写 profile 链接、不修改 DSH。已有 Entry ID、核心停用总开关、各组件的独立选择和记忆数据均保持不变。0.5.18 与 0.5.19 由单独的就绪条目 `dsh-mnemon/starter`（`mnemon-starter`）完成这一步，组件组等它提供 `mnemonStarterReady`；0.5.20 起两者合为一个条目，插件页不再显示单独的就绪行，组件组也不会因为它被关闭而一直等待。

Mnemon 同时在自己的传输注入作用域内注册 Web RPC，已运行的官方 Connection 无需重启。使用 bundle 或核心开关控制整套组合。在 0.5.18 与 0.5.19 中关闭 `dsh-mnemon/starter`，`mnemon-bundle` 会一直等待 `mnemonStarterReady`：`dsh web` 照常启动但没有记忆系统，桌面版则按启动失败处理，见[安装与启动](../guides/installation.md#dsh-提示waiting-for-service-mnemonstarterready)。更新到 0.5.20 或之后的版本后，profile patch 中残留的 `- id: mnemon-starter` 不再对应任何条目，宿主会忽略它（桌面版日志提示 `patch: entry "mnemon-starter" not found`），可以删除这两行。

代价在 DSH 的配置 schema 导出：`dsh web --dump-config-schema` 只识别原生 `cordis:group` 与 `cordis:include`，会把 `mnemon-bundle` 报告为无法识别的树载体，并略去其中各组件的 schema，与 DSH 自带的 agent preset 相同。运行时配置、插件页与 profile patch 不受影响。

官方 WebUI 首次安装后，可以在同一宿主进程中点击“立即启用”；已安装但停用的 bundle 也可直接启动。更新或卸载 Node 已加载过的包时，仍须遵循 DSH 的正常重启要求，这一机制不替换已加载模块。例如原地更新后不重启就启用组件，会提示新版本才有的入口未导出（`ERR_PACKAGE_PATH_NOT_EXPORTED`）：从 0.5.17 或更早的版本更新时是 `./starter`，从 0.5.18 或 0.5.19 更新时是 `./bundle`。加载器不会为运行中的条目更换模块，因此从 0.5.18 或 0.5.19 更新时，也可能是运行中的旧组件组一直等待已移除的 `mnemonStarterReady`（`mnemon-bundle (dsh-mnemon/bundle): pending …`）。重启后两者都会恢复。

<a id="dsh-017-bundle-组件列表"></a>

## DSH 0.2.0 上的 bundle 组件列表

与 0.1.7 一样，DSH 0.2.0 的“插件 → DSH Mnemon”详情页会把 `mnemon-bundle` 内部容器列为“已关闭”的组件（0.5.20 起显示为 `dsh-mnemon/bundle`，此前为 `cordis:group`）。9 个实际组件全部运行时，列表显示“共 10 个 · 9 运行中 · 1 已停用”。点击容器开关会返回 `unknown-plugin`，中文界面提示“组件启用失败：找不到该插件”（[上游问题 #649](https://github.com/dsh-external/issues/issues/649)）。DSH 0.2.1 不再列出这个容器。

这是宿主的展示与管理清单不一致：bundle 声明列表包含原生 group，但可管理插件清单明确排除了 group。该行的“已关闭”不代表 Mnemon 核心或其子插件已停用，也不能据此判断记忆读写是否正常。

遇到这一现象时：

1. 查看“记忆系统 → 状态”以及实际 Source、Strategy 组件的状态。如果只有内部容器误显示关闭，而所需组件和读写正常，可以继续使用；实际组件报错或读写失败仍需单独排查。
2. 停用或恢复整套组合时，使用顶层 `dsh-mnemon` bundle 开关，或对应 `mnemon` 条目的核心组件开关；不要使用 `mnemon-bundle` 容器行的开关。DSH 列出该行时，DSH Mnemon 配置页会在组件列表上方注明这一点。
3. 保留已有配置和记忆。此显示问题不需要重置数据，也不需要迁移配置或记忆。

Starter 保留稳定的 group ID 和已有 `mnemon` 配置目标。停用核心会停止其 Source、Strategy 和私有 Provider 子项；重新启用后，各组件恢复各自的独立选择。移除 group 会让仍启用的依赖项等待缺失的核心；将 group 改为匿名条目则可能在 profile 重载后留下旧实例。不要通过删除容器、稳定 ID 或修改分组声明来隐藏这一行。[正式宿主生命周期回归](../development/README.md#测试归属与覆盖)在不修改已安装宿主的前提下，验证管理器持久化、重启及旧版字面值／表达式停用标志。

<a id="dsh-017-设置恢复"></a>

## 来自旧宿主的设置

DSH 0.1.7 用基于 Config 的表单替代了 `settings.register()` 和 `settings-file`，之后的版本沿用这一方式。Mnemon 提供动态 Config 字段，现有界面操作通过宿主检查 revision 的 profile 写入器持久化；修改传输权限仍需正常重载插件。

Mnemon 消息使用 Session V3、V4 均接受的生产者专属来源 `dsh-mnemon`。过滤和去重仍识别历史包装，以及 DSH 迁移后的 `plugin:dsh-mnemon` 消息；本改动不会重写已有 Session 文件。委派的子 Agent 收到的任务则是一条用户消息，以它的首行标记；见[委派的子会话](./workflows.md#委派的子会话)。

旧宿主留下的 `settings.yaml` 会由 DSH 一次性导入 profile，并保留为 `<profile home>/settings.yaml.imported`。启动时，Mnemon 可将这份备份恢复到可编辑的根 `mnemon` 条目，包括根设置、`mnemon-ui` 对话开关，以及仅属于当前 profile 的精确 `mnemon-view-*` / `mnemon-plugins-*` 命名空间。当前 profile 的显式值优先，包括显式清空的插件选择；已有 Source 和 Strategy 条目保持原样；Strategy 条目使用动态表达式时，会保留原表达式并跳过该条目的旧覆盖值，避免将当前求值固定下来。恢复后会在根 Config 中记录 `legacySettingsImported: true`，备份文件保持不变。

若 Mnemon 启动时原 `settings.yaml` 仍存在，由 DSH 执行导入；完成后再重启一次该 profile，恢复 Mnemon 专属偏好。DSH 未公开导入完成信号，因此 Mnemon 等待新宿主进程，避免并发写入。只读或归属不明确的根条目不会被修改；相关旧设置节损坏时，不做部分导入，也不标记完成。请保留备份，参考启动诊断后再修复；不会猜测自定义根 ID 或其他 profile 的 hash。

回滚到这样的旧宿主时，保留 profile patch 和旧设置备份，并重新安装支持该宿主的 dsh-mnemon 版本（见[更早的 DSH](#更早的-dsh)）。此后修改的设置不会自动反向导出到旧设置文件，需要恢复对应备份或在旧宿主重新设置；Runtime、档案、记忆空间与 Provider 数据不受影响。

<a id="ptc-idle-review-history-recovery"></a>

## PTC 空闲审查历史恢复

v0.5.38 的自动审查可能在 `turn/end` 之后执行 PTC 可用性探测。DSH v4 读取器随后会以 `tool/ptc-dispatch-start is outside an open turn` 拒绝整个会话。v0.5.39–v0.5.43 将探针移到 `agent/turn-stopping` 后，虽然位于回合内，却仍在 step 外，留下的孤儿 PTC 记录可能让 Auto 审查拒绝此后所有工具调用（#602）。准入现改为在 `step/start` 之后、可等待的 `agent/request` 钩子中执行，同一回合和策略至多检查一次，并在 step 关闭前等待全部收尾；停止钩子只消费检查结果。普通原生工具/PTC 自动审查保留权限检查、配额与取消语义。宿主支持批量工具执行与 `tools.checkGuards` 时，启用原生 `auto` 权限预设的会话会先检查 Agent 作用域的工具可见性与守卫，并以不绑定会话的独立宿主调用完成可用性探测，避免写入孤儿 `tool/ptc-dispatch-start` 记录和触发 `AUTO_REVIEW_FAILED` 缺少根调用报错（#704）；后台审查 Agent 自身由模型发起的工具调用仍继续接受 Auto 审查与既有工具守卫。旧宿主继续使用绑定 Agent 的探测。升级防止新增 step 外记录，不自动改写已有历史。

对于受影响的**未继承历史的 v4 根会话**，包内恢复 CLI 可以生成单独副本。先停止 DSH，备份整个会话目录，并在已存在的备份目录中选择新输出路径：

```bash
dsh-mnemon-repair-session --input /backup/session.v4.jsonl.zstd
dsh-mnemon-repair-session --input /backup/session.v4.jsonl.zstd --output /recovered/session.v4.jsonl.zstd
```

第一条命令仅预览。生成副本时只识别已完成 step 或回合之后、位于 step 外成对出现、保留原始 UUID 关联且结果参数为空的 `mnemon_subagent_result` 探测，并将完整审计数据保留为可忽略的 Mnemon 恢复记录。所有事件位置、时间戳、对话消息和无关原始行均保留，不截断历史，也不修改记忆存储。支持普通 JSONL 和带校验和的 Zstandard；从不覆盖输入或已有输出。继承/子会话、孤立探测、写工具调用、非空结果、歧义字段及被其他事件引用的探测记录都会被拒绝。

`migrationValidated: false` 表示 CLI 不为会话的其余部分提供有效性保证。请先用同一 DSH 版本在隔离会话存储中加载恢复副本，验证后在 DSH 停止时替换这一代文件，并离线保留原件。若 DSH 仍拒绝读取或 CLI 提示形状不受支持，保留原件请求诊断，不要删除记录。

## 旧版 DSH 宿主

以下内容只适用于[上表](#更早的-dsh)中由较早 dsh-mnemon 版本支持的宿主。

### DSH 0.1.7 上的桌面版窗口

DSH 0.1.7 桌面版不为 `dsh-app://app/` 页面声明传输方式。dsh-mnemon 0.5.18 及更早的版本因此把桌面窗口当成远程页面：所有调用经 API Gateway，默认的 `remoteAccess: read-only` 使运行时记忆、记忆空间与插件设置在界面中只读，而 Agent 工具仍可写入（[#310](https://github.com/omdsh-dev/dsh-mnemon/issues/310)）。0.5.19 起这样的页面使用本地通道，见[桌面版窗口](#桌面版窗口)。

验证方式：模拟桌面壳的 Electron 窗口注册与官方桌面版相同的 `dsh-app` 标准安全协议，把请求代理到只监听 127.0.0.1 的 Host。已发布的 0.5.18 在 DSH 0.1.7-rc.2 上复现了只读（13 次 Mnemon 调用全部经 API Gateway）；修复后在 DSH 0.1.7-rc.2 与 0.2.0-rc.1（`ownsHost: true`）上均可添加运行时记忆，写入经本地 `/dsh-mnemon-write`，记忆空间与插件设置可编辑；通过可信 authority 打开的远程页面仍然只读并显示原因。

### 桌面版的 Profile generation

Desktop 可能删除插件 generation 内的私有 `@deepseek-ai/*` 包，改用宿主自己的框架版本。Mnemon 使用宿主公开的 Volatile API 构建动态设置 schema，DSH `0.1.7-rc.2` 通过 Cosmokit `1.8.5` 提供这些 API。宿主若携带不含这些 API 的旧版 Cosmokit（例如 `1.8.3`），即属于不受支持的宿主，请在该环境继续使用 dsh-mnemon `v0.5.16`。

受影响的 `0.5.13` 安装中，Desktop 的回退分支会将缺少 `createVolatile` 导出的真实错误隐藏为 `Cannot find package 'dsh-mnemon'`。平铺 `mnemon-bundle` 不能修复该导入失败。Starter 保留 group、根停用总开关、独立 Source/Strategy 选择、私有 Provider 子项和已有设置命名空间。在所属 profile 更新 Mnemon 后重启即可；本修复不需要迁移记忆或配置。

## 验证与证据

### 受支持的宿主

根测试在锁定的 0.2.1-rc.5 基线上运行，CI 还会在从 npm 安装的正式 DSH 版本上运行（`pnpm run test:installed-dsh`，见[开发指南](../development/README.md#环境与命令)）；真实宿主测试组合的是它所运行的那个 DSH。在受支持版本上，启用与不启用可选策略的 Headless、Starter 的激活契约以及 Git 同步检查都通过；只有 `--check-declared-rows` 在 0.2.0-rc.2 上因分组行列表失败。

当前验证命令见[开发与验证](../development/README.md)。机制测试通过不是 LLM 质量评测通过；特定 OS 与真实 CLI 检查在没有对应环境时可能跳过。

### 产品素材

[WebUI 图集](../../assets/webui/README.md)覆盖双语桌面页面、DSH 的插件页与 DSH Mnemon 的页面，以及 390 × 844 下的窄屏布局（较长名称会截断，英文界面中当前的记忆系统标签可能位于屏幕之外）。它没有复测所有 Host 设置页、DSH 0.2.0 或真实手机，因此不宣称完整支持手机。

<a id="其他记录"></a>

### 旧版宿主

较早 DSH 宿主上的历史版本记录见[安装图集](../../assets/install/README.md)与 [CHANGELOG.zh-CN.md](../../../CHANGELOG.zh-CN.md)。
