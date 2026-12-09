---
'dsh-mnemon': patch
---

Degrade a disposed memory generation host to an unavailable composition.

`MemoryGenerationHost.acquire()` reported a plain `Error` once the host was disposed, while `AgentMemoryTurn.begin()` only degrades a turn when the failure is recognisable through `isMemoryCompositionUnavailable()`. A background task acquires a lease for every turn, so a host retired mid-task aborted the turn before it started: the task session recorded its setup events and no `turn/start`, and the draft or backtest only settled when its deadline expired.

`acquire()` now throws `MemoryCompositionUnavailableError` with a `host-disposed` diagnostic, so the turn runs without memory and the task completes.
