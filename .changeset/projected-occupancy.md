---
"lossless-core": patch
"pi-lossless": patch
---

Read occupancy from the context Pi sends after a compaction. The stale-report guard compared Pi's token count, which measures the compacted projection, with an estimate of the full history it replaced. Past a certain size the guard took the real count for a leftover from another process and used the estimate, so a compacted session could report more than 100% on every turn, rebuild its projection each time, and start summarizer passes early. One observed session reported 122% while the provider measured 11%. The estimate now covers the projection while the pin still matches the messages, the model and the window. When a pin is dropped or cleared, the turn that returns to the full history uses the estimate instead of the projection's smaller count, so a switch to a smaller window no longer reads as nearly empty, and neither count is sampled for calibration. No config key, migration or metric schema changes.
