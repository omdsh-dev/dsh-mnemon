---
"dsh-mnemon-source-memory-spaces": patch
---

Decode Windows NTSTATUS crash exit codes and POSIX terminating signals for Mnemon Native CLI failures, run a bounded `--version` startup self-check on crash or empty-output exits, invalidate CLI discovery cache on crash, and surface the resolved CLI path, detected version, and upgrade guidance in single-line errors.

为 Mnemon Native CLI 失败解码常见 Windows NTSTATUS 崩溃码与 POSIX 终止信号，在进程崩溃或无输出退出时执行有界 `--version` 启动自检、刷新 CLI 发现缓存，并在单行错误中给出实际解析到的 CLI 路径、检测到的版本与升级建议。
