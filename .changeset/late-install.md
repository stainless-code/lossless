---
"lossless-core": patch
"opencode-lossless": patch
"pi-lossless": patch
---

Install the OpenCode plugin in a session that is already long, and the summaries follow the order of the session. The turns before the install were stored behind the ones after it, so one summary could mix turn 36 with turn 30, and requests went by without any help. Now the first request after the install stores the earlier turns in their place, and summaries start right away.

Results of parallel tool calls and answers that reach the plugin late are put in place the same way, before each request.

A store that is already in the wrong order is put right at the next request. Summaries that mixed two places are dropped and written again, which costs some summary calls once. Everything the host's last compaction left out of the session stays as it was stored, because the plugin can no longer see its order. A `history-arranged` row in the metrics counts what was stored, moved and dropped. No config key or migration changes.

A pass that was cut off by a crash no longer blocks later ones for good. Its record counted as alive when another process had the same number after a restart, which is usual in a container.
