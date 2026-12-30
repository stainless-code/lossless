---
"lossless-core": patch
"pi-lossless": patch
"opencode-lossless": patch
---

Replace the old part of a session at the swap line, also when every turn is a single request. In a plain chat the old part grew by one turn before its summaries were ready, so they never matched it exactly: nothing was replaced, and each turn paid for another pass. Now ready summaries replace exactly the messages they cover, and what became old in the meantime stays as it is until the next replacement. In Pi 1.12 with a 128,000-token window and 45 single-request turns, the old part is now replaced once, at 73% of the window, with 23 summary calls. Before, it was never replaced, with 30 calls, and Pi compacted by itself at 87%.

A session picks up its stored summaries sooner after a restart, because they no longer have to end at the same message as the old part.

A summarizer that keeps failing is no longer asked again on every turn. After three passes without a replacement, the next one waits ten minutes.

A summary no longer spans a message that another summary already holds. That could happen when a very large part was summarized at once, and it hid the other summary. `/lcm doctor` and `/lossless-diagnose` name such summaries in a store from before, and `--repair` drops them so that the next pass writes them again.

After Pi's own compaction, a message Pi kept is no longer sent next to a summary that already covers it.

For code that calls `applyContextPolicy` directly: the dependency `spanBounds` is now `rowsOf`, which `LcmStore` provides, and a `kick` names `waitingFrom`, the entry to count failed passes by. No config key or migration changes.
