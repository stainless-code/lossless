---
"opencode-lossless": patch
---

An undo in OpenCode no longer hides messages that nobody took back. That happened when a prompt was sent while a turn was still running, a compaction came between the two, and the prompt was undone. The end of the earlier turn was then marked as undone too, so searches and new summaries left it out.
