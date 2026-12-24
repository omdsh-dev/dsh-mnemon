---
"dsh-mnemon": patch
---

Protect newly added Memory Spaces during Pack merge commits and rollbacks by writing registry and active-store metadata before publishing additions, holding pre-publication SQLite exclusive locks on POSIX, and retaining unlocked published additions with registry reconciliation instead of deleting them on partial failure.
