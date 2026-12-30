---
"lossless-core": patch
"opencode-lossless": patch
---

An undo in OpenCode hides fewer messages that nobody took back. When a prompt was sent while a turn was still running, a compaction came between the two, and the prompt was undone, the end of the earlier turn was marked as undone too. So searches and new summaries left it out. The plugin now notes in the session's store what the undo covers, also for the case that OpenCode is restarted before the next prompt.

- Messages that an earlier version marked this way stay marked. `lcm_grep` with `include_removed` still reads them.
- It can still happen when a second compaction came before the undo, or when the undo is the first thing after a restart.
