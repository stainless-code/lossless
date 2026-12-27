---
"pi-lossless": patch
---

Keep what a session learns about a model with that model. The token calibration and the context window a provider states in an overflow error were both stored under the model the session started with. After a mid-session switch, a smaller model's limit could cap the larger one, now and each time that session was reopened, and the two models' counts were mixed into one ratio. Each model now has its own, and switching back restores it. Values an earlier version stored under the wrong model are not repaired.

A request that fails after a pin is dropped no longer lets the retry read too low: Pi still reports the count of the last request that worked, so that count now stays tied to the request it measured. `/lcm status`, `doctor` and `diagnose` no longer describe the previous session's projection when a session starts without a shutdown before it. No config key, migration or metric schema changes.
