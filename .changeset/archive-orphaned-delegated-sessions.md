---
"dsh-mnemon": patch
---

Fix startup archival of orphaned delegated sessions (`mnemon-run-v1-*`, `mnemon-review-v1-*`, `mnemon-review-owner-v1-*`, and interrupted/blank `mnemon-task-v1-*` shells) after Host crashes or restarts by injecting `agents` into the startup repair scope, extending orphan verification to managed review children, blank setup stubs, and interrupted or orphaned delegated runs, and setting a deterministic `Mnemon · Idle review` title on managed review owners while preserving completed, user-restored, pinned, grouped, renamed, and human-continued sessions.
