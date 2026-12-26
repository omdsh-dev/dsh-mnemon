---
"dsh-mnemon": patch
"dsh-mnemon-source-memory-spaces": patch
---

Keep deleted Memory Spaces deleted after a Git sync, and carry the deletion to machines whose copy has not changed since they last matched the branch.
Ignore stale deletion evidence when rebuilding a registry. Preserve local backups and concurrent metadata edits.
