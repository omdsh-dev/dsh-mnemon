---
"dsh-mnemon": patch
---

Coalesce startup and revision-sync settings reads into a single bundled `/dsh-mnemon-settings/get` RPC, eliminate redundant Host `forms.describe()` scans per settings read, and deduplicate cold-session `turn-activities` reads.
