# 文档中心

**简体中文** | [English](../en/README.md) | [项目首页](../../README.zh-CN.md)

dsh-mnemon 为 DeepSeek Harness 提供三类记忆：每一轮都会用到的**运行时记忆**、问题需要时才检索的**项目档案**，以及存放在你所选 Provider 上的长期证据**记忆空间**。主策略决定它们如何参与每一轮对话，主策略与增强都在插件页中选择。从默认的分层策略开始即可，日常使用无需管理插件。

[![可组合记忆插件页中的记忆组合面板](../assets/webui/zh-CN/plugin-composition.jpg)](./guides/ui-guide.md#在插件页中)

## 使用记忆系统

| 要完成的事 | 指南 |
|---|---|
| 从零安装并启动：网页、桌面版或命令行，到第一条记忆 | [安装与启动](./guides/installation.md) |
| 保存并用上第一批记忆 | [入门指南](./guides/getting-started.md) |
| 熟悉对话、记忆系统与插件页 | [界面指南](./guides/ui-guide.md) |
| 了解每个组件与策略能做什么 | [能力地图](./guides/capabilities.md) |
| 选择并接入长期记忆后端 | [Provider 指南](./guides/memory-providers.md) |
| 管理技能，让它们从对话中改进，测试它们并安装更多技能 | [技能管理](./guides/skills.md) |
| 备份、迁移存储或排查故障 | [运维指南](./guides/operations.md) |
| 升级已有安装 | [兼容性与升级](./reference/compatibility.md) |

## 查阅具体约定

| 问题 | 参考 |
|---|---|
| 有哪些设置，在哪里编辑、保存在哪里？ | [配置参考](./reference/configuration.md) |
| 数据保存在哪，怎样共享和归档？ | [存储模型](./reference/storage-model.md) |
| 读取、写入和整理何时发生？ | [生命周期与流程](./reference/workflows.md) |
| 提供哪些工具、命令、RPC 通道与界面区域？ | [接口参考](./reference/interfaces.md) |

## 制作扩展

| 要完成的事 | 开发文档 |
|---|---|
| 理解 Source、Strategy、View、归属与界面区域 | [架构设计](./development/architecture.md) |
| 开发 Source、Strategy、增强或 Provider | [插件开发](./development/extensions.md) |
| 让皮肤适配 Mnemon 背景与透明度 | [皮肤开发](./development/skin-integration.md) |
| 构建、测试与真实 WebUI 截图 | [开发与验证](./development/README.md) |
| 为独立包管理版本和发布 | [发布流程](./development/releasing.md) |
| 参与贡献：规则与验证脚本 | [贡献指南](../../CONTRIBUTING.zh-CN.md) · [脚本](../../scripts/README.md)（英文） |

## 最新变化

- 记忆空间的 3D 图谱新增可选星图。键盘焦点保留在当前弹窗内，输入法选词时不再误触表单操作。切换工作区或同步连接后，旧请求的响应不再覆盖当前视图。 [v1.0.14](https://github.com/omdsh-dev/dsh-mnemon/releases/tag/v1.0.14)
- 支持 DSH 0.4.1-alpha.2。修复新版 Cordis 下委派记忆任务和空闲复盘找不到模型提供方的问题。更正或删除记忆后，Auto 模式可继续审查工具调用。 [v1.0.13](https://github.com/omdsh-dev/dsh-mnemon/releases/tag/v1.0.13)
- Mnemon 已适配新版组件的服务注册与卸载方式。记忆空间会等待所有 Provider 就绪，加载失败时会清理已启动的 Provider，方便重试。支持的 DSH 版本和默认设置保持不变。 [v1.0.12](https://github.com/omdsh-dev/dsh-mnemon/releases/tag/v1.0.12)
- 支持在 DSH 0.4.1-alpha.1 上安装和使用 Mnemon。写入意外中断导致记忆文件全零或截断时，Mnemon 会在核验数据后自动恢复，并保留损坏原件。 [v1.0.11](https://github.com/omdsh-dev/dsh-mnemon/releases/tag/v1.0.11)
- 支持 DSH 0.4.0-rc.2。OPS 委派写入可以分步查找已获授权的记忆工具。运行时记忆新增「精简记忆提示词」选项，默认关闭，开启后保留原有工具。 [v1.0.10](https://github.com/omdsh-dev/dsh-mnemon/releases/tag/v1.0.10)
- 静默空闲复盘收到线程摘要后，临时会话也能正常归档。Windows 上的嵌入状态检查会保留原始超时提示。在对话中首次启用记忆空间后，可在同一会话的下一轮重试检索。 [v1.0.9](https://github.com/omdsh-dev/dsh-mnemon/releases/tag/v1.0.9)
- 新增对 DSH 0.4.0-rc.1 的支持，运行时记忆列表优先显示置顶条目，减少 Windows 上 ByteRover 的重复探活。支持删除会话的宿主可在自动复盘成功后清理本次临时会话，默认关闭。 [v1.0.8](https://github.com/omdsh-dev/dsh-mnemon/releases/tag/v1.0.8)
- 各设备升级并完成首次同步后，在记忆页删除原生记忆空间，其他设备下次同步时也会删除未改动的副本。如果副本的记忆、名称或描述有改动，或目录中留有本地备份，副本会保留。 [v1.0.7](https://github.com/omdsh-dev/dsh-mnemon/releases/tag/v1.0.7)
- 启用 OPS 按需工具目录后，PTC 会话中的子智能体也能找到已获授权的工具，将记忆写入指定的记忆空间。即使 ByteRover 命令正常退出，连接失败时也会显示异常。 [v1.0.6](https://github.com/omdsh-dev/dsh-mnemon/releases/tag/v1.0.6)
- 技能复盘能识别只读子智能体在最终回复中返回的有效结果。PTC 模式下，通过 `tools.skill` 加载的技能也会计入使用记录，复盘时可以读取对应的 `SKILL.md`。 [v1.0.5](https://github.com/omdsh-dev/dsh-mnemon/releases/tag/v1.0.5)
- 在 DSH 0.4.0-alpha.1 上，工作区路径由默认环境提供时，记忆页也能正常加载。跨设备同步遗忘操作后，新增记忆仍可继续合并。Pack 合并即使回滚，也会保留 CLI 已确认写入的记忆。 [v1.0.4](https://github.com/omdsh-dev/dsh-mnemon/releases/tag/v1.0.4)
- 升级到 DSH 0.4.0-alpha.1 后可正常安装和启用 Mnemon。PTC 会话按原有权限使用记忆工具、委派写入和自动复盘，子任务可在结果格式错误时重试。保留对旧版 DSH 的支持，无需迁移数据。 [v1.0.3](https://github.com/omdsh-dev/dsh-mnemon/releases/tag/v1.0.3)
- 实验性功能 Mneko 的页面和本机桥接在所有平台上默认关闭。开启后，可将 80+ 种 Agent 的已授权会话作为记忆来源，换个窗口也能接着上次的进度工作。已有手动设置保持不变。 [v1.0.2](https://github.com/omdsh-dev/dsh-mnemon/releases/tag/v1.0.2)
- 修复 DSH 0.3.0-rc.4 混用旧版协议包时记忆页无法加载的问题。运行时记忆可按需启用记忆空间内容检索，默认关闭。自动选择服务时，规则只剩一个候选就直接采用，不再为此创建空会话。 [v1.0.1](https://github.com/omdsh-dev/dsh-mnemon/releases/tag/v1.0.1)
- Mneko 作为内置 Source 加入记忆系统。桌面端桥接默认开启，启动失败时自动按关闭处理，并支持在 macOS、Windows 与 Linux 上一键安装和更新 Mneko 桌面端。官方 Source 与 Strategy 均已兼容 dsh-mnemon 1.x。 [v1.0.0](https://github.com/omdsh-dev/dsh-mnemon/releases/tag/v1.0.0)
- Mnemon Native 现在可以并行检索不同的记忆空间。生成技能草稿时会修复 YAML 元数据中缺失的引号，子智能体以字符串返回的 JSON 对象也能正常校验。 [v0.5.73](https://github.com/omdsh-dev/dsh-mnemon/releases/tag/v0.5.73)
- 在 Windows 上，Mnemon Native 和 ByteRover 会优先使用已安装的 CLI，避免误选 NVM v2 的代理程序。自动查找也支持 pnpm 全局目录和 Yarn Classic 的多层启动脚本。 [v0.5.72](https://github.com/omdsh-dev/dsh-mnemon/releases/tag/v0.5.72)
- 在同一模型上切换推理强度时，内容未变的运行时记忆快照会保留在原位，便于复用提示词前缀。 [v0.5.71](https://github.com/omdsh-dev/dsh-mnemon/releases/tag/v0.5.71)
- 空闲审查会在工具反复被拒时停止，步数和时长上限可调。设置页减少了重复请求。备份工具可识别四个全局数据目录。 [v0.5.70](https://github.com/omdsh-dev/dsh-mnemon/releases/tag/v0.5.70)
- 未配置自动收集规则时，运行时记忆使用「精简」模式。「本回合记忆」会统计 PTC 调用。技能市场预览会显示文件总数，并在安装前提示超限。 [v0.5.69](https://github.com/omdsh-dev/dsh-mnemon/releases/tag/v0.5.69)
- 大技能包可按草案改动范围备份和恢复。分层策略可选用额外只读源。文档检索仅更新访问时间时，保留原有提示词前缀。 [v0.5.68](https://github.com/omdsh-dev/dsh-mnemon/releases/tag/v0.5.68)
- 已排除的工作区也能在记忆源加载期间恢复会话。新增可检索文档时可复用原有提示词前缀。Windows 支持从 pnpm 和 npm 自定义目录查找命令。 [v0.5.67](https://github.com/omdsh-dev/dsh-mnemon/releases/tag/v0.5.67)
- 新增对 DSH 0.3.0-alpha.1 的支持，保留对现有 0.2.x 宿主的兼容。现在可以改名或合并本地技能、指定技能目录，以及限制跨会话的空闲复盘。 [v0.5.66](https://github.com/omdsh-dev/dsh-mnemon/releases/tag/v0.5.66)
- 记忆宿主已卸载时，当前回合可以继续。PTC 空闲复盘误发直接工具调用后，可以改用 `run_code` 重试，并在外层调用成功后记录结果。 [v0.5.65](https://github.com/omdsh-dev/dsh-mnemon/releases/tag/v0.5.65)
- DSH Mnemon 设置页按「组合」「存储」「通用」分组，切换标签页时会保留未应用的修改。档案长标题下的「编辑」和「删除」保持同排，启动清理也减少了重复读取会话数据。 [v0.5.64](https://github.com/omdsh-dev/dsh-mnemon/releases/tag/v0.5.64)
- 「存入记忆」的自动保存会显示耗时，关闭再打开仍可查看结果。DSH 启动就绪后会补跑已到期的 Git 备份，无需凭据的本地仓库也可正常备份。 [v0.5.63](https://github.com/omdsh-dev/dsh-mnemon/releases/tag/v0.5.63)
- `/mnemon` 随配置中的语言偏好切换，新生成的技能建议也采用所选语言。Mnemon Native CLI 崩溃时，记忆空间会显示实际调用的程序和退出原因。 [v0.5.62](https://github.com/omdsh-dev/dsh-mnemon/releases/tag/v0.5.62)
- DSH 0.2.3-alpha.3 的 PTC 会话按权限展示记忆工具，只读会话跳过写入型复盘。DSH 无法弹出必要的写入确认时，Mnemon 会说明原因。文档工作区被移走后，其他记忆来源仍可使用。 [v0.5.61](https://github.com/omdsh-dev/dsh-mnemon/releases/tag/v0.5.61)
- 生成带附件的技能草案时，如果回传的 JSON 格式有误，同一子代理有一次重新提交结果的机会。附件列表后多写右花括号时，提示会指出具体错误。[v0.5.60](https://github.com/omdsh-dev/dsh-mnemon/releases/tag/v0.5.60)
- 路径末尾有空格的工作区可以正常使用记忆功能。重启后会归档中断的后台会话，技能进化页也支持删除已处理的建议。[v0.5.59](https://github.com/omdsh-dev/dsh-mnemon/releases/tag/v0.5.59)
- [v0.5.58](https://github.com/omdsh-dev/dsh-mnemon/releases/tag/v0.5.58) · 自动 Git 备份在重启后按上次同步时间续算。设置页读取失败会自动重试，仍然失败时会显示原因。
- [v0.5.57](https://github.com/omdsh-dev/dsh-mnemon/releases/tag/v0.5.57) · 缩小 Starter 前端包，保留设置页的八种语言和独立记忆空间工作台的完整翻译。
- [v0.5.56](https://github.com/omdsh-dev/dsh-mnemon/releases/tag/v0.5.56) · 统一 Mnemon Web UI 的 DSH 提示气泡，运行时记忆调用缺少参数时给出字段说明与示例。
- [v0.5.55](https://github.com/omdsh-dev/dsh-mnemon/releases/tag/v0.5.55) · 缩小前端体积，支持最多 24 小时的闲时复盘等待，并让会话冻结快照在项目档案和记忆空间的日常更新中保持稳定。
- [v0.5.51](https://github.com/omdsh-dev/dsh-mnemon/releases/tag/v0.5.51)：支持项目档案与记忆空间独立全局共享、可选 BM25 索引召回及空闲审查稳定性修复。
- [v0.5.50](https://github.com/omdsh-dev/dsh-mnemon/releases/tag/v0.5.50)：重新整理设置层级，优化窄窗口布局和记忆空间图谱，并减少技能页的重复读取。
- [v0.5.49](https://github.com/omdsh-dev/dsh-mnemon/releases/tag/v0.5.49)：按需记忆召回、DSH 0.2.2-rc.5 静默托管空闲审查及水位线重试恢复。
- [v0.5.48](https://github.com/omdsh-dev/dsh-mnemon/releases/tag/v0.5.48)：修复可选策略激活与 Cordis 根上下文兼容，减少后台任务干扰，并增加可选 3D 记忆概览。

[更新日志](../../CHANGELOG.zh-CN.md) · [版本历史](./releases/README.md) · [路线图](./roadmap.md)

指南描述当前版本。产品媒体统一保存在 [docs/assets](../assets/README.md)（[WebUI](../assets/webui/README.md)、[技能管理](../assets/skills/README.md)、[安装引导](../assets/install/README.md)）。内部 Host RPC 不属于对外插件 SDK。
