---
"dsh-mnemon": patch
---

Fix delegated memory tool availability and View tool listings under DSH 0.2.3 PTC root tool registries (`setRoot()`).

On DSH 0.2.3-alpha.3, a PTC session now advertises its scoped memory tools. Read-only sessions skip write-oriented reminders and idle review. Authorized delegated writes retain their tools and use the existing DSH guards.
