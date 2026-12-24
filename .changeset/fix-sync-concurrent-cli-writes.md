---
"dsh-mnemon": patch
---

Preserve concurrent `mnemon` CLI writes during Memory Space merge imports and Git sync by leaving unchanged databases untouched in place and applying merged space updates inside an exclusive SQLite transaction on the live database file.
