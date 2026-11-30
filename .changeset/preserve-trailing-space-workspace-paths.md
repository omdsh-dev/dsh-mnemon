---
"dsh-mnemon": patch
"dsh-mnemon-source-documents": patch
"dsh-mnemon-source-runtime": patch
"dsh-mnemon-source-skills": patch
---

Preserve trailing and leading whitespace in non-blank workspace paths across the Host runtime, lifecycle, workspace exclusion policy, Documents source, Runtime git-branch detection, and Skills source instead of calling `.trim()` on paths that exist on POSIX filesystems.
