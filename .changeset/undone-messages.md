---
"lossless-core": patch
"opencode-lossless": patch
---

A search in OpenCode no longer finds messages that were undone, also not a search from another session. They stay in the store with a mark, as Pi does it for a branch that was left. `lcm_grep` returns them with `include_removed`, marked `[removed]`. Only what OpenCode reports as undone gets the mark, so messages undone before this version are still found.
