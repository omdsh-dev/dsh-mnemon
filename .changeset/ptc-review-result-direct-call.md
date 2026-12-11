---
"dsh-mnemon": patch
---

Avoid rejected direct `mnemon_subagent_result` calls under the PTC preset (#818). Automatic review admission now probes through `run_code` first on known PTC targets (across DSH 0.2.1 `presentAs('ptc')`, DSH 0.2.2 `setExecutor()` sessions with `ptc` preset or `run_code`-only request headers, and DSH 0.2.3 PTC roots) and remembers code-mode transport across turns with native fallback if `run_code` is unknown. PTC subagent prompts now emit unconditional `run_code` instructions on DSH 0.2.2 `setExecutor()` PTC sessions, and direct-call rejection recovery for `mnemon_subagent_result` explicitly guides `await tools.mnemon_subagent_result({ requestId, result })` without repeating completed writes.

避免在 PTC 预设下对 `mnemon_subagent_result` 发起被拒的直接顶层调用（#818）。自动复盘准入现在会在已知 PTC 目标（覆盖 DSH 0.2.1 `presentAs('ptc')`、DSH 0.2.2 `setExecutor()` 的 `ptc` 预设或仅含 `run_code` 的请求头，以及 DSH 0.2.3 PTC 根）上优先经由 `run_code` 探测，并跨轮次记住代码模式（在 `run_code` 未知时自动回退原生探测）。DSH 0.2.2 `setExecutor()` PTC 会话中的子 Agent 提示词现在直接给出无条件的 `run_code` 调用指引，且 `mnemon_subagent_result` 直接调用被拒时的恢复提示会明确要求通过 `await tools.mnemon_subagent_result({ requestId, result })` 仅补交结果而不重复已完成写入。
