---
"pi-lossless": patch
---

Keep what a session learns about a model with that model. The token calibration and the context window a provider states in an overflow error were both stored under the model the session started with. After a mid-session switch, a smaller model's limit could cap the larger one, now and each time that session was reopened, and the two models' counts were mixed into one ratio. Each model now has its own, compaction and the `/lcm` commands use the one of the model in use, and switching back restores it. A resumed session also keeps its stored ratio until it has three new samples to judge by, and a new session no longer takes Pi's own first estimate for a measurement, which delayed its calibration. Values an earlier version stored under the wrong model are not repaired.

Read occupancy correctly when Pi has no measured count for the context on hand. After an automatic retry, and with a provider that reports no usage, Pi estimates the full history, which held a compacted session near its uncompacted size. After a failed request, Pi still reports the last one that worked, which could make the full history look small. A compacted session now uses the estimate of what it sends in both cases, and a smaller count left by a compacted request no longer stands in for the full history. The first turn after `/tree` follows the same rule, because the count on the new branch may have measured either.

`/lcm status`, `doctor` and `diagnose` no longer describe the previous session's projection when a session starts without a shutdown before it. No config key, migration or metric schema changes.
