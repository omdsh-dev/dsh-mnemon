---
"dsh-mnemon-source-memory-spaces": patch
"dsh-mnemon-provider-byterover": patch
---

Defer Windows NVM for Windows v2 (shim mode) `.nodejs` and `proxy.exe` hardlinked shims behind real `pnpm`, `npm`, and `yarn` launchers and native binaries during automatic Mnemon and ByteRover CLI discovery, support pnpm `config.yaml` kebab-case `global-bin-dir`, `%~dp0` shims without a trailing slash, and Yarn Classic global discovery and two-hop `.cmd` launchers.
