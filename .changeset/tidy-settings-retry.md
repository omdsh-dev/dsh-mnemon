---
"dsh-mnemon": patch
---

Retry a transient settings read instead of reporting the Host as unauthorized.

The Memory System configuration page could settle on "check whether the Host
grants the settings RPC" for the whole session, surviving restarts, while the
settings RPC answered normally. A single early read failure was published as
unavailable and never retried, the connection reset only refreshed component
counts, and the error page offered no way out.

The read now retries with backoff before publishing unavailable, logs the real
error, re-reads on connection reset, and the page offers a retry action.
