---
"dsh-mnemon": patch
---

Avoid reading undeclared `ctx.credentials` on Cordis contexts and defer automatic Git backup scheduling until DSH Loader startup settles, preventing overdue startup catch-up pushes and settings RPC credential lookups from throwing `cannot get property "credentials" without inject`.
