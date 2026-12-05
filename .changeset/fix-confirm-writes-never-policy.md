---
"dsh-mnemon": patch
---

Deny model memory writes with an explicit approval-policy reason instead of issuing a doomed approval prompt when `confirmWrites` is enabled and the session's effective DSH approval policy is `never` (such as under `danger-full-access`), preventing silent 0 ms auto-rejections logged as `"the user rejected tool"`.
