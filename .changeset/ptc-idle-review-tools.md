---
"dsh-mnemon": patch
---

Fix PTC idle reviews and delegated subagents failing with `UNKNOWN_TOOL` when a model invokes `mnemon_document_search` or other Mnemon tools directly instead of through `run_code` (#811). PTC subagent prompts now direct permitted Mnemon tool and `mnemon_subagent_result` calls through `run_code` (`await tools.<name>(...)`), omit document-tool instructions when Documents tools are unavailable, and inject bounded `run_code` recovery guidance if a direct call to an allowed Mnemon tool returns `UNKNOWN_TOOL`. Automatic review admission now uses `registered()` visibility on DSH 0.2.3 PTC roots under Auto, isolated reviews prefer the parent's live `composedPreset`, and idle review skips cleanly (or fails fast on explicit delegation) when `mnemon_subagent_result` is hidden from PTC bindings.

修复在 PTC 预设下，模型直接调用 `mnemon_document_search` 或其他 Mnemon 工具而非通过 `run_code` 调用导致空闲审查和委派子 Agent 报 `UNKNOWN_TOOL` 失败的问题（#811）。PTC 子 Agent 提示词现在会明确要求通过 `run_code`（`await tools.<name>(...)`）调用允许的 Mnemon 工具和 `mnemon_subagent_result`，在档案工具不可用时省略档案工具指令，并在模型误对允许的 Mnemon 工具发起直接顶层调用返回 `UNKNOWN_TOOL` 时注入有界的 `run_code` 恢复提示。同时，DSH 0.2.3 PTC 根在 Auto 模式下的自动审查准入改为支持 `registered()` 可见性查询，隔离审查优先沿用父会话的实时 `composedPreset`，并在 PTC 绑定隐藏 `mnemon_subagent_result` 时安全跳过空闲审查（显式委派则快速失败）。
