---
"dsh-mnemon": patch
---

Replace `new Function` file evaluation in `dsh-mnemon/testing`'s `loadMemoryClientArtifact()` with Node's `createRequire` module loader and guard published `lib/*.js` artifacts against dynamic code evaluation.
