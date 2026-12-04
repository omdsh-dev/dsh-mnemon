---
"dsh-mnemon": patch
---

Fix delegated memory tool availability and View tool listings under DSH 0.2.3 PTC root tool registries (`setRoot()`).

On DSH hosts where a PTC root tool registry returns only `run_code` from `tools.get()`, `MnemonSubagentCoordinator` now resolves delegated write and review allowlists from Mnemon's live registered tool set (preserving optional-Source exclusions and DSH's ancestor restrictions/guards), preserves `MNEMON VIEW TOOLS` listings in model wakes, recognizes `setRoot()` for batch tool execution and text-only PTC transport guards, and fails fast with an actionable error before spawning a delegated child if required memory tools are unavailable.
