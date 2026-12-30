---
"lossless-core": patch
"pi-lossless": patch
"opencode-lossless": patch
---

A pass that was taken for a dead one, for example after a night in standby, can no longer store a summary once the messages have been put in order. Such a summary was linked to the wrong messages.

Opening a store in two processes at the same moment no longer fails with "database is locked" or "trigger messages_ai already exists". The second one waits. A message that another process stored at that moment could also be missing from the search.
