---
"dsh-mnemon": patch
---

Accept a JSON-stringified object for `mnemon_subagent_result.result` before schema validation, and recover schema-valid JSON objects from final assistant prose when a read-only delegated run completes without calling the result tool.
