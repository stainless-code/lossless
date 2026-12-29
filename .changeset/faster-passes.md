---
"lossless-core": patch
"pi-lossless": patch
"opencode-lossless": patch
---

Compact faster. A pass asked for its summaries one after another, so a long session kept sending its full history until the last answer arrived. Up to four now run at once, both the first-level summaries and the groups that condense them. In a simulation with latencies taken from real OpenCode sessions, a pass of 19 first-level summaries went from about 17 minutes to about 7, with the same number of calls and the same tree.

The token budgets still apply: a call that might not fit next to the ones in flight waits for their real cost instead of being refused. If the calls in flight cost more than estimated, the pass budget can be overshot by up to four calls instead of one. If a call fails while others are running, with a rate limit, a timeout, an unavailable provider or an error the summarizer cannot name, it is asked again alone before any fallback model is tried, and the rest of that pass runs one call at a time. That pass records one `summarizer-serialized` metric row, and the report counts them by cause. When a provider is down, a pass can try up to four more summaries than before until it gives up.

Fix a pass that never ended. When two live passes condensed the same summaries, the second one repeated its group forever, because the first one's row stays hidden until it commits. It now stops, uses what it has, and records `condensation-stalled` with the reason `claimed`. No config key or migration changes.
