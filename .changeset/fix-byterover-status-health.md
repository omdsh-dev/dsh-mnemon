---
"dsh-mnemon-provider-byterover": patch
---

Validate ByteRover health checks using `brv status --format json` and fail closed when exit-zero output reports `success: false`, invalid JSON, or an unrecognized status envelope.
