---
"dsh-mnemon": patch
"dsh-mnemon-source-documents": patch
---

Degrade Documents `facts()` to `unavailable:workspace-unavailable` when a registered workspace directory is deleted, renamed, or not a directory instead of throwing, preserve `cause` and allowlisted path-free failure reason codes in `SourceReadFailure`, and surface the unavailable reason (with workspace path on the Host management surface only) while keeping model-visible `view.diagnostics` redacted.
