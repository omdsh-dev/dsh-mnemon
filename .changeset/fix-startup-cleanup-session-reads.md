---
"dsh-mnemon": patch
---

Use `sessionQuery.observeSession` with `projectionMode: 'none'` (disposing each observation lease immediately) for startup task-session cleanup and cold skill-activity reads instead of `sessionQuery.readSession`, avoiding repeated full session-store listings per candidate on startup, and treat DSH's synthetic `interrupted` turn-end reason as an interrupted delegated run.
