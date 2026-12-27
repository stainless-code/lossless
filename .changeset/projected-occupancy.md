---
"lossless-core": patch
"pi-lossless": patch
---

Read occupancy from the context Pi sends after a compaction. The stale-report guard compared Pi's token count, which measures the compacted projection, with an estimate of the full history it replaced. Past a certain size the guard took the real count for a leftover from another process and used the estimate, so a compacted session could report more than 100% for the rest of its life, re-apply its summary every turn, and pay for cuts it already had. One observed session reported 122% while the provider measured 11%. The estimate now covers the projection while the pin still matches the messages, the model and the window, and the full history otherwise. Existing sessions recover on their next turn. No config key, migration or metric row changes.
