---
"dsh-mnemon": patch
"dsh-mnemon-source-memory-spaces": patch
---

Add fair shared/exclusive locking to `withMemoryStorageLock` and scope Mnemon Native CLI locks per store so multi-space recalls and read-only snapshots run concurrently without racing same-store writes or data-dir mutations.
