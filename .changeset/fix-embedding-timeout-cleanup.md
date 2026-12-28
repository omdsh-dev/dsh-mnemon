---
"dsh-mnemon-source-memory-spaces": patch
---

Wait for terminated Mnemon CLI child processes to exit before removing temporary scratch directories, retry transient Windows cleanup locks without masking the real timeout error, and report the subcommand name instead of temporary directory paths on `--data-dir` timeouts (#918).
