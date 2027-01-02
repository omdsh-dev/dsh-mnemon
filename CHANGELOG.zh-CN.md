# 更新日志

**简体中文** | [English](./CHANGELOG.md) | [项目主页](./README.zh-CN.md)

本文件汇总各主要版本摘要；每个版本的完整发布说明与制品校验信息见 [GitHub Releases](https://github.com/omdsh-dev/dsh-mnemon/releases)。

## v1.0

- [v1.0.14 · 可选星图与更顺手的编辑体验](https://github.com/omdsh-dev/dsh-mnemon/releases/tag/v1.0.14) · 记忆空间的 3D 图谱新增可选星图。键盘焦点保留在当前弹窗内，输入法选词时不再误触表单操作。切换工作区或同步连接后，旧请求的响应不再覆盖当前视图。
- [v1.0.13 · 适配 DSH 0.4.1-alpha.2，修复 Auto 工具审查](https://github.com/omdsh-dev/dsh-mnemon/releases/tag/v1.0.13) · 支持 DSH 0.4.1-alpha.2。修复新版 Cordis 下委派记忆任务和空闲复盘找不到模型提供方的问题。更正或删除记忆后，Auto 模式可继续审查工具调用。
- [v1.0.12 · 预适配 Cordis 4.0.0-rc.17](https://github.com/omdsh-dev/dsh-mnemon/releases/tag/v1.0.12) · Mnemon 已适配新版组件的服务注册与卸载方式。记忆空间会等待所有 Provider 就绪，加载失败时会清理已启动的 Provider，方便重试。支持的 DSH 版本和默认设置保持不变。
- [v1.0.11 · 适配 DSH 0.4.1-alpha.1，支持运行时记忆恢复](https://github.com/omdsh-dev/dsh-mnemon/releases/tag/v1.0.11) · 支持在 DSH 0.4.1-alpha.1 上安装和使用 Mnemon。写入意外中断导致记忆文件全零或截断时，Mnemon 会在核验数据后自动恢复，并保留损坏原件。
- [v1.0.10 · DSH 0.4.0-rc.2 适配、委派写入修复和可选的精简提示词](https://github.com/omdsh-dev/dsh-mnemon/releases/tag/v1.0.10) · 支持 DSH 0.4.0-rc.2。OPS 委派写入可以分步查找已获授权的记忆工具。运行时记忆新增「精简记忆提示词」选项，默认关闭，开启后保留原有工具。
- [v1.0.9 · 修复空闲复盘会话归档和记忆空间检索提示](https://github.com/omdsh-dev/dsh-mnemon/releases/tag/v1.0.9) · 静默空闲复盘收到线程摘要后，临时会话也能正常归档。Windows 上的嵌入状态检查会保留原始超时提示。在对话中首次启用记忆空间后，可在同一会话的下一轮重试检索。
- [v1.0.8 · 兼容 DSH 0.4.0-rc.1，可选清理复盘临时会话](https://github.com/omdsh-dev/dsh-mnemon/releases/tag/v1.0.8) · 新增对 DSH 0.4.0-rc.1 的支持，运行时记忆列表优先显示置顶条目，减少 Windows 上 ByteRover 的重复探活。支持删除会话的宿主可在自动复盘成功后清理本次临时会话，默认关闭。
- [v1.0.7 · Git 同步支持删除整个记忆空间](https://github.com/omdsh-dev/dsh-mnemon/releases/tag/v1.0.7) · 各设备升级并完成首次同步后，在记忆页删除原生记忆空间，其他设备下次同步时也会删除未改动的副本。如果副本的记忆、名称或描述有改动，或目录中留有本地备份，副本会保留。
- [v1.0.6 · 修复委派写入与 ByteRover 状态误报](https://github.com/omdsh-dev/dsh-mnemon/releases/tag/v1.0.6) · 启用 OPS 按需工具目录后，PTC 会话中的子智能体也能找到已获授权的工具，将记忆写入指定的记忆空间。即使 ByteRover 命令正常退出，连接失败时也会显示异常。
- [v1.0.5 · 修复技能复盘结果识别与 PTC 技能记录](https://github.com/omdsh-dev/dsh-mnemon/releases/tag/v1.0.5) · 技能复盘能识别只读子智能体在最终回复中返回的有效结果。PTC 模式下，通过 `tools.skill` 加载的技能也会计入使用记录，复盘时可以读取对应的 `SKILL.md`。
- [v1.0.4 · 修复工作区路径解析与记忆同步](https://github.com/omdsh-dev/dsh-mnemon/releases/tag/v1.0.4) · 在 DSH 0.4.0-alpha.1 上，工作区路径由默认环境提供时，记忆页也能正常加载。跨设备同步遗忘操作后，新增记忆仍可继续合并。Pack 合并即使回滚，也会保留 CLI 已确认写入的记忆。
- [v1.0.3 · 支持 DSH 0.4.0-alpha.1](https://github.com/omdsh-dev/dsh-mnemon/releases/tag/v1.0.3) · 升级到 DSH 0.4.0-alpha.1 后可正常安装和启用 Mnemon。PTC 会话按原有权限使用记忆工具、委派写入和自动复盘，子任务可在结果格式错误时重试。保留对旧版 DSH 的支持，无需迁移数据。
- [v1.0.2 · Mneko 改为按需开启](https://github.com/omdsh-dev/dsh-mnemon/releases/tag/v1.0.2) · 实验性功能 Mneko 的页面和本机桥接在所有平台上默认关闭。开启后，可将 80+ 种 Agent 的已授权会话作为记忆来源，换个窗口也能接着上次的进度工作。已有手动设置保持不变。
- [v1.0.1 · 恢复 DSH 升级后的记忆页](https://github.com/omdsh-dev/dsh-mnemon/releases/tag/v1.0.1) · 修复 DSH 0.3.0-rc.4 混用旧版协议包时记忆页无法加载的问题。运行时记忆可按需启用记忆空间内容检索，默认关闭。自动选择服务时，规则只剩一个候选就直接采用，不再为此创建空会话。
- [v1.0.0 · 记忆系统接入 Mneko](https://github.com/omdsh-dev/dsh-mnemon/releases/tag/v1.0.0) · Mneko 作为内置 Source 加入记忆系统。桌面端桥接默认开启，启动失败时自动按关闭处理，并支持在 macOS、Windows 与 Linux 上一键安装和更新 Mneko 桌面端。官方 Source 与 Strategy 均已兼容 dsh-mnemon 1.x。

## v0.5

- [v0.5.73 · 加快多空间记忆检索](https://github.com/omdsh-dev/dsh-mnemon/releases/tag/v0.5.73) · Mnemon Native 现在可以并行检索不同的记忆空间。生成技能草稿时会修复 YAML 元数据中缺失的引号，子智能体以字符串返回的 JSON 对象也能正常校验。
- [v0.5.72 · Windows 下的 CLI 查找](https://github.com/omdsh-dev/dsh-mnemon/releases/tag/v0.5.72) · 在 Windows 上，Mnemon Native 和 ByteRover 会优先使用已安装的 CLI，避免误选 NVM v2 的代理程序。自动查找也支持 pnpm 全局目录和 Yarn Classic 的多层启动脚本。
- [v0.5.71 · 切换推理强度时保留记忆快照](https://github.com/omdsh-dev/dsh-mnemon/releases/tag/v0.5.71) · 在同一模型上切换推理强度时，内容未变的运行时记忆快照会保留在原位，便于复用提示词前缀。
- [v0.5.70 · 空闲审查上限、设置加载与备份目录识别](https://github.com/omdsh-dev/dsh-mnemon/releases/tag/v0.5.70) · 空闲审查会在工具反复被拒时停止，步数和时长上限可调。设置页减少了重复请求。备份工具可识别四个全局数据目录。
- [v0.5.69 · 收集规则、PTC 活动统计与技能预览](https://github.com/omdsh-dev/dsh-mnemon/releases/tag/v0.5.69) · 未配置自动收集规则时，运行时记忆使用「精简」模式。「本回合记忆」会统计 PTC 调用。技能市场预览会显示文件总数，并在安装前提示超限。
- [v0.5.68 · 技能备份、只读源与文档检索](https://github.com/omdsh-dev/dsh-mnemon/releases/tag/v0.5.68) · 大技能包可按草案改动范围备份和恢复。分层策略可选用额外只读源。文档检索仅更新访问时间时，保留原有提示词前缀。
- [v0.5.67 · 会话恢复与文档检索](https://github.com/omdsh-dev/dsh-mnemon/releases/tag/v0.5.67) · 已排除的工作区也能在记忆源加载期间恢复会话。新增可检索文档时可复用原有提示词前缀。Windows 支持从 pnpm 和 npm 自定义目录查找命令。
- [v0.5.66 · DSH 0.3 预览版、技能管理与复盘限额](https://github.com/omdsh-dev/dsh-mnemon/releases/tag/v0.5.66) · 新增对 DSH 0.3.0-alpha.1 的支持，保留对现有 0.2.x 宿主的兼容。现在可以改名或合并本地技能、指定技能目录，以及限制跨会话的空闲复盘。
- [v0.5.65 · 回合续行与 PTC 空闲复盘](https://github.com/omdsh-dev/dsh-mnemon/releases/tag/v0.5.65) · 记忆宿主已卸载时，当前回合可以继续。PTC 空闲复盘误发直接工具调用后，可以改用 `run_code` 重试，并在外层调用成功后记录结果。
- [v0.5.64 · 设置标签页、档案操作与启动清理](https://github.com/omdsh-dev/dsh-mnemon/releases/tag/v0.5.64) · DSH Mnemon 设置页按「组合」「存储」「通用」分组，切换标签页时会保留未应用的修改。档案长标题下的「编辑」和「删除」保持同排，启动清理也减少了重复读取会话数据。
- [v0.5.63 · 保存进度与重启后的 Git 自动备份](https://github.com/omdsh-dev/dsh-mnemon/releases/tag/v0.5.63) · 「存入记忆」的自动保存会显示耗时，关闭再打开仍可查看结果。DSH 启动就绪后会补跑已到期的 Git 备份，无需凭据的本地仓库也可正常备份。
- [v0.5.62 · 命令与技能语言、Native CLI 崩溃诊断](https://github.com/omdsh-dev/dsh-mnemon/releases/tag/v0.5.62) · `/mnemon` 随配置中的语言偏好切换，新生成的技能建议也采用所选语言。Mnemon Native CLI 崩溃时，记忆空间会显示实际调用的程序和退出原因。
- [v0.5.61 · PTC 会话工具、写入确认与工作区异常处理](https://github.com/omdsh-dev/dsh-mnemon/releases/tag/v0.5.61) · DSH 0.2.3-alpha.3 的 PTC 会话按权限展示记忆工具，只读会话跳过写入型复盘。DSH 无法弹出必要的写入确认时，Mnemon 会说明原因。文档工作区被移走后，其他记忆来源仍可使用。
- [v0.5.60 · 带附件的技能草案](https://github.com/omdsh-dev/dsh-mnemon/releases/tag/v0.5.60) · 模型在附件列表后多写右花括号时，子代理会收到一次针对该错误的纠正提示。草案仍失败时，错误详情会给出解析原因，并省略原始工具参数。
- [v0.5.59 · 工作区路径、后台会话与技能建议](https://github.com/omdsh-dev/dsh-mnemon/releases/tag/v0.5.59) · 路径末尾有空格的工作区能正确读写文档、发现技能。DSH 重启后会归档中断的 Mnemon 后台任务。删除已处理的技能建议时会保留已采纳的技能及其版本历史。
- [v0.5.58 · 重启后按期备份，设置页读取失败可重试](https://github.com/omdsh-dev/dsh-mnemon/releases/tag/v0.5.58)
- [v0.5.57 · 更轻的 Starter 前端包](https://github.com/omdsh-dev/dsh-mnemon/releases/tag/v0.5.57)
- [v0.5.56 · 统一界面提示与更清晰的运行时记忆报错](https://github.com/omdsh-dev/dsh-mnemon/releases/tag/v0.5.56)
- [v0.5.55 · 更轻的前端与可配置的闲时复盘](https://github.com/omdsh-dev/dsh-mnemon/releases/tag/v0.5.55)
- [v0.5.54 · 可选记忆快照冻结与可靠的闲时复盘](https://github.com/omdsh-dev/dsh-mnemon/releases/tag/v0.5.54)
- [v0.5.53 · 多语言界面与更稳妥的更新](https://github.com/omdsh-dev/dsh-mnemon/releases/tag/v0.5.53)
- [v0.5.52 · 维护整理与稳定的 README 链接](https://github.com/omdsh-dev/dsh-mnemon/releases/tag/v0.5.52)
- [v0.5.51 · 共享存储与可选索引召回](https://github.com/omdsh-dev/dsh-mnemon/releases/tag/v0.5.51)
- [v0.5.50 · 更清晰的设置与记忆工作台](https://github.com/omdsh-dev/dsh-mnemon/releases/tag/v0.5.50)
- [v0.5.49 · 按需记忆与更可靠的空闲审查](https://github.com/omdsh-dev/dsh-mnemon/releases/tag/v0.5.49)
- [v0.5.48: 更可靠的激活与更安静的记忆任务](https://github.com/omdsh-dev/dsh-mnemon/releases/tag/v0.5.48)
- [v0.5.47: 更清晰的设置与可选记忆控制](https://github.com/omdsh-dev/dsh-mnemon/releases/tag/v0.5.47)
- [v0.5.46：更可靠的记忆任务与工作区控制](https://github.com/omdsh-dev/dsh-mnemon/releases/tag/v0.5.46)
- [v0.5.45: 可靠的空闲审查与更清楚的技能管理](https://github.com/omdsh-dev/dsh-mnemon/releases/tag/v0.5.45)
- [v0.5.44: 更稳妥的技能自动化与记忆交互](https://github.com/omdsh-dev/dsh-mnemon/releases/tag/v0.5.44)
- [v0.5.43: 可靠的技能自动化与固定运行时记忆](https://github.com/omdsh-dev/dsh-mnemon/releases/tag/v0.5.43)
- [v0.5.42: 有界运行时快照与可靠的记忆管理](https://github.com/omdsh-dev/dsh-mnemon/releases/tag/v0.5.42)
- [v0.5.41: DSH 任务兼容与可靠的技能草案](https://github.com/omdsh-dev/dsh-mnemon/releases/tag/v0.5.41)
- [v0.5.40: 同轮档案编辑与正式 RC1 支持](https://github.com/omdsh-dev/dsh-mnemon/releases/tag/v0.5.40)
- [v0.5.39: 可靠的记忆回合与新版 DSH 支持](https://github.com/omdsh-dev/dsh-mnemon/releases/tag/v0.5.39)
- [v0.5.38：减少会话切换读取与可靠的空闲审查](https://github.com/omdsh-dev/dsh-mnemon/releases/tag/v0.5.38)
- [v0.5.37：技能模型、运行时容量与可靠状态](https://github.com/omdsh-dev/dsh-mnemon/releases/tag/v0.5.37)
- [v0.5.36：技能复盘修复与设置控制](https://github.com/omdsh-dev/dsh-mnemon/releases/tag/v0.5.36)
- [v0.5.35：更稳妥的记忆更新与技能评测](https://github.com/omdsh-dev/dsh-mnemon/releases/tag/v0.5.35)
- [v0.5.34：越用越好的技能](https://github.com/omdsh-dev/dsh-mnemon/releases/tag/v0.5.34)
- [v0.5.33：Git 同步能找到它的令牌，记忆任务不再留下空会话](https://github.com/omdsh-dev/dsh-mnemon/releases/tag/v0.5.33)
- [v0.5.32：更清楚的存入回执与记忆空间自带设置](https://github.com/omdsh-dev/dsh-mnemon/releases/tag/v0.5.32)
- [v0.5.31：支持 DSH 0.2.1-rc.1 与任务 Agent 模型选择](https://github.com/omdsh-dev/dsh-mnemon/releases/tag/v0.5.31)
- [v0.5.30：写入目标、向量覆盖与同步修复](https://github.com/omdsh-dev/dsh-mnemon/releases/tag/v0.5.30)
- [v0.5.29：Git 同步、Provider 与记忆包修复](https://github.com/omdsh-dev/dsh-mnemon/releases/tag/v0.5.29)
- [v0.5.28：Git 同步体验与可靠性](https://github.com/omdsh-dev/dsh-mnemon/releases/tag/v0.5.28)
- [v0.5.27：支持 DSH 0.2.1-alpha.2，以及与 dshmarket 并存的记忆 Source](https://github.com/omdsh-dev/dsh-mnemon/releases/tag/v0.5.27)
- [v0.5.26：跨机器的 Git 同步，以及 DSH 0.2.1 上的记忆子 Agent](https://github.com/omdsh-dev/dsh-mnemon/releases/tag/v0.5.26)
- [v0.5.25：没有记忆空间也能工作的记忆，以及保存位置的选择](https://github.com/omdsh-dev/dsh-mnemon/releases/tag/v0.5.25)
- [v0.5.24：完整的实体计数与按需查找的相关记忆](https://github.com/omdsh-dev/dsh-mnemon/releases/tag/v0.5.24)
- [v0.5.23：记忆压缩、查询与多路召回性能优化](https://github.com/omdsh-dev/dsh-mnemon/releases/tag/v0.5.23)
- [v0.5.22：应用内更新、会话标签页与 Ollama 上的子代理](https://github.com/omdsh-dev/dsh-mnemon/releases/tag/v0.5.22)
- [v0.5.21：大型 Native 记忆空间与更精简的热记忆](https://github.com/omdsh-dev/dsh-mnemon/releases/tag/v0.5.21)
- [v0.5.20：不再有单独的 Starter 开关](https://github.com/omdsh-dev/dsh-mnemon/releases/tag/v0.5.20)
- [v0.5.19：支持 DSH 0.2、桌面版管理记忆与新手安装指引](https://github.com/omdsh-dev/dsh-mnemon/releases/tag/v0.5.19)
- [v0.5.18：安装后直接启用与桌面 CLI 静默运行](https://github.com/omdsh-dev/dsh-mnemon/releases/tag/v0.5.18)
- [v0.5.17：可组合策略与组件设置](https://github.com/omdsh-dev/dsh-mnemon/releases/tag/v0.5.17)
- [v0.5.16：中文元数据、原生 Sidebar 与 Source 滚动](https://github.com/omdsh-dev/dsh-mnemon/releases/tag/v0.5.16)
- [v0.5.15：USER 工具写入、Runtime 元数据与皮肤接口](https://github.com/omdsh-dev/dsh-mnemon/releases/tag/v0.5.15)
- [v0.5.14：Desktop 加载、OpenViking User Key 与 Agent Teams 审查](https://github.com/omdsh-dev/dsh-mnemon/releases/tag/v0.5.14)
- [v0.5.13：工作区、Builtin 与 DSH 0.1.7 兼容修复](https://github.com/omdsh-dev/dsh-mnemon/releases/tag/v0.5.13)
- [v0.5.12：兼容 DSH RC 与 Alpha](https://github.com/omdsh-dev/dsh-mnemon/releases/tag/v0.5.12)
- [v0.5.11：隐藏 Windows Git 分支查询窗口](https://github.com/omdsh-dev/dsh-mnemon/releases/tag/v0.5.11)
- [v0.5.10：精确记忆写入与自动审阅限制](https://github.com/omdsh-dev/dsh-mnemon/releases/tag/v0.5.10)
- [v0.5.9：运行时归档目标与旧会话恢复](https://github.com/omdsh-dev/dsh-mnemon/releases/tag/v0.5.9)
- [v0.5.8：运行时归档安全与审查可靠性](https://github.com/omdsh-dev/dsh-mnemon/releases/tag/v0.5.8)
- [v0.5.7：DSH 0.1.5 兼容与文档归档](https://github.com/omdsh-dev/dsh-mnemon/releases/tag/v0.5.7)
- [v0.5.6：内置工作区存储与记忆可靠性](https://github.com/omdsh-dev/dsh-mnemon/releases/tag/v0.5.6)
- [v0.5.5：远程 RPC 路由与浅色素材](https://github.com/omdsh-dev/dsh-mnemon/releases/tag/v0.5.5)
- [v0.5.4：统一记忆空间表达](https://github.com/omdsh-dev/dsh-mnemon/releases/tag/v0.5.4)
- [v0.5.3：更清晰的版本维护](https://github.com/omdsh-dev/dsh-mnemon/releases/tag/v0.5.3)
- [v0.5.2：Starter 原子停用与独立发版](https://github.com/omdsh-dev/dsh-mnemon/releases/tag/v0.5.2)
- [v0.5.1：Desktop 与回合可靠性](https://github.com/omdsh-dev/dsh-mnemon/releases/tag/v0.5.1)
- [v0.5.0：Composable Memory Plugins](https://github.com/omdsh-dev/dsh-mnemon/releases/tag/v0.5.0)
- [v0.5.0-rc.1：Composable Memory Plugins](https://github.com/omdsh-dev/dsh-mnemon/releases/tag/v0.5.0-rc.1)
## v0.4

- [v0.4.7：DSH 0.1.2-rc.1 兼容](https://github.com/omdsh-dev/dsh-mnemon/releases/tag/v0.4.7)
- [v0.4.6：DSH Session 事件接口兼容](https://github.com/omdsh-dev/dsh-mnemon/releases/tag/v0.4.6)
- [v0.4.5：Better Sidebar 兼容性](https://github.com/omdsh-dev/dsh-mnemon/releases/tag/v0.4.5)
- [v0.4.4：DSH 会话投影接口兼容](https://github.com/omdsh-dev/dsh-mnemon/releases/tag/v0.4.4)
- [v0.4.3：折叠侧栏图标对齐](https://github.com/omdsh-dev/dsh-mnemon/releases/tag/v0.4.3)
- [v0.4.2：共用 Builtin 入口与规范配置](https://github.com/omdsh-dev/dsh-mnemon/releases/tag/v0.4.2)
- [v0.4.1：可靠的设置订阅与跨时区 Pack 导出](https://github.com/omdsh-dev/dsh-mnemon/releases/tag/v0.4.1)
- [v0.4.0：Sidebar 唯一入口的记忆系统](https://github.com/omdsh-dev/dsh-mnemon/releases/tag/v0.4.0)
## v0.3

- [v0.3.6：可靠的异步 Recall 与 Web 工作流](https://github.com/omdsh-dev/dsh-mnemon/releases/tag/v0.3.6)
- [v0.3.5：双版本 DSH Host 兼容](https://github.com/omdsh-dev/dsh-mnemon/releases/tag/v0.3.5)
- [v0.3.4：作用域运行时记忆与容量控制](https://github.com/omdsh-dev/dsh-mnemon/releases/tag/v0.3.4)
- [v0.3.3：修正 Checkpoint 子代理用量](https://github.com/omdsh-dev/dsh-mnemon/releases/tag/v0.3.3)
- [v0.3.2：确定性运行时与托管嵌入配置](https://github.com/omdsh-dev/dsh-mnemon/releases/tag/v0.3.2)
- [v0.3.1：实体查阅与侧边栏体验修整](https://github.com/omdsh-dev/dsh-mnemon/releases/tag/v0.3.1)
- [v0.3.0：可组合记忆内核](https://github.com/omdsh-dev/dsh-mnemon/releases/tag/v0.3.0)
## v0.2

- [v0.2.16：原子化运行时记忆容量维护](https://github.com/omdsh-dev/dsh-mnemon/releases/tag/v0.2.16)
- [v0.2.15：DSH rc.2 兼容与更稳健的任务 Agent](https://github.com/omdsh-dev/dsh-mnemon/releases/tag/v0.2.15)
- [v0.2.14：透明皮肤下清晰可读的侧边栏](https://github.com/omdsh-dev/dsh-mnemon/releases/tag/v0.2.14)
- [v0.2.13：DSH rc.8 兼容升级](https://github.com/omdsh-dev/dsh-mnemon/releases/tag/v0.2.13)
- [v0.2.12：顶层移动端弹层与稳定拖拽](https://github.com/omdsh-dev/dsh-mnemon/releases/tag/v0.2.12)
- [v0.2.11：响应式且可靠的弹窗交互](https://github.com/omdsh-dev/dsh-mnemon/releases/tag/v0.2.11)
- [v0.2.10：可靠更新与子 Agent 结果交接](https://github.com/omdsh-dev/dsh-mnemon/releases/tag/v0.2.10)
- [v0.2.9：运行时记忆字面量安全](https://github.com/omdsh-dev/dsh-mnemon/releases/tag/v0.2.9)
- [v0.2.8：有界召回质量](https://github.com/omdsh-dev/dsh-mnemon/releases/tag/v0.2.8)
- [v0.2.7：隔离的子 Agent 结果通道](https://github.com/omdsh-dev/dsh-mnemon/releases/tag/v0.2.7)
- [v0.2.6：远端安全的 UI 可靠性](https://github.com/omdsh-dev/dsh-mnemon/releases/tag/v0.2.6)
- [v0.2.5：缓存稳定的运行时记忆](https://github.com/omdsh-dev/dsh-mnemon/releases/tag/v0.2.5)
- [v0.2.4：受信远程设置](https://github.com/omdsh-dev/dsh-mnemon/releases/tag/v0.2.4)
- [v0.2.2：远程记忆空间激活](https://github.com/omdsh-dev/dsh-mnemon/releases/tag/v0.2.2)
- [v0.2.1：运行时记忆中的字面花括号](https://github.com/omdsh-dev/dsh-mnemon/releases/tag/v0.2.1)
- [v0.2.0：可插拔的三层记忆系统](https://github.com/omdsh-dev/dsh-mnemon/releases/tag/v0.2.0)
