---
"dsh-mnemon": patch
---

Anchor automatic Git sync scheduling to the persisted `state/sync/last-run.json` timestamp so overdue backups catch up immediately after Host restarts and settings updates or manual syncs preserve the active interval.
