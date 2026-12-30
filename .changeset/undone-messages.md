---
"lossless-core": patch
"opencode-lossless": patch
---

A search in OpenCode no longer finds messages that were undone, also not a search from another session. They stay in the store with a mark, as Pi does it for a branch that was left. `lcm_grep` returns them with `include_removed`, marked `[removed]`. Messages undone before this version get their mark with the next prompt in their session, except where the session was compacted just before or after the undo.
