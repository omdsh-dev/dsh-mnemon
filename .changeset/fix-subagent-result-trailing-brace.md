---
"dsh-mnemon": patch
---

Clarify exact two-brace JSON closing in delegated `mnemon_subagent_result` completion and retry instructions (`]}}`, never `]}` or `]}}}`), send trailing-character correction guidance when the model adapter rejects extra JSON after a valid payload, strip raw `Received arguments:` blocks from surfaced subagent failure details, and avoid misleading token-budget guidance when a skill draft fails with malformed completion-tool JSON.
