---
"dsh-mnemon": patch
"dsh-mnemon-provider-hindsight": patch
"dsh-mnemon-provider-holographic": patch
"dsh-mnemon-source-documents": patch
"dsh-mnemon-source-memory-spaces": patch
"dsh-mnemon-source-runtime": patch
"dsh-mnemon-source-skills": patch
"dsh-mnemon-strategy-auto-capture": patch
"dsh-mnemon-strategy-default-three-tier": patch
"dsh-mnemon-strategy-general": patch
"dsh-mnemon-strategy-scoped": patch
---

Reduce structural complexity and hot-path latency across core composition, official sources and providers, host session runtime, and WebUI client projections without altering persistence formats or public contracts:

- Core and strategies: collapse three-pass JSON validation/cloning/freezing into a single DAG pass with `O(1)` frozen-subtree memoization, index contribution registry installs and route/action dispatch, add a timer-free synchronous `readSource` fast path, fold turn wake projections in one pass, and partition strategy sources in a single `sourceInstanceKey` read per source.
- Official sources and providers: eliminate per-turn `git` subprocess spawns on non-Git directories, add `BigIntStats`-validated snapshot/projection/search/skill caches with full external-overwrite invalidation, snapshot Memory Space registries once per federated/pinned recall or batch write, and index Holographic postings and Hindsight adjacency lists for linear search and BFS traversal.
- Host runtime: index session BM25 recall candidates via `WeakMap` postings, add adaptive reverse session-event paging (`16 -> 64 -> 256`) and anchor-validated incremental surface/turn caches, cache `ReviewLedger` snapshots by `statSync` metadata, index tool family availability via bitmasks, and prune Pack merge conflict checks with Sorensen-Dice length bounds.
- WebUI client: add incremental `O(1)` structural sharing for `scopeSubagentTokenUsage`, replace `O(n^3)` component dependency scans with a single-pass `DashboardIndex` and delta-based `planSwitches`, scope `SkillTurnTail` updates to changed turns, replace `view-store` JSON serialization diffs with indexed structural equality, and memoize localized text resolution chains.
