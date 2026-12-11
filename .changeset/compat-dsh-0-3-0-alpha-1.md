---
"dsh-mnemon": patch
"dsh-mnemon-provider-byterover": patch
"dsh-mnemon-provider-hindsight": patch
"dsh-mnemon-provider-holographic": patch
"dsh-mnemon-provider-honcho": patch
"dsh-mnemon-provider-mem0": patch
"dsh-mnemon-provider-mnemon-native": patch
"dsh-mnemon-provider-openviking": patch
"dsh-mnemon-provider-retaindb": patch
"dsh-mnemon-provider-supermemory": patch
"dsh-mnemon-source-documents": patch
"dsh-mnemon-source-memory-spaces": patch
"dsh-mnemon-source-runtime": patch
"dsh-mnemon-source-skills": patch
"dsh-mnemon-strategy-auto-capture": patch
"dsh-mnemon-strategy-default-three-tier": patch
"dsh-mnemon-strategy-general": patch
"dsh-mnemon-strategy-light-context": patch
"dsh-mnemon-strategy-scoped": patch
---

Support `@deepseek-ai/dsh@0.3.0-alpha.1` alongside `0.2.2-rc.5` and earlier supported `0.2.x` hosts without feature degradation:

- Extend `dsh-mnemon` `engines.dsh` and DSH peer ranges to admit `>=0.3.0-alpha.1 <0.4.0-0` alongside existing `0.2.x` ranges, declare `@deepseek-ai/dsh-typert-protocol` optional in `peerDependenciesMeta` for standalone SDK consumers, widen `@deepseek-ai/cordis` peers across all workspace packages for Cordis `4.2.0-alpha`, and declare React 18/19 (`^18.2.0 || ^19.0.0`) peer compatibility across client plugin packages.
- Adapt `MnemonTooltip` and client hooks for React 19 (`props.ref` forwarding without touching deprecated `element.ref`) and DSH 0.3.0's pointer-event tooltip triggers while keeping React 18 and 0.2.x mouse-event support intact.
- Recognize DSH 0.3.0 local continuable subagent providers (`continuable: true` alongside `prepareContinuable`), `INVALID_TOOL_ARGUMENTS` malformed completion retries and error details over generic `Subagent failure (code: ...)` wrappers, `agent-message` relayed delegated prompts in orphaned-run cleanup and legacy task continuation, and `ToolCallParent` guard checks under root tool registries.
