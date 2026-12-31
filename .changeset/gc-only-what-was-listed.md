---
"pi-lossless": patch
"opencode-lossless": patch
"lossless-core": patch
---

**`--apply` deletes only what was listed.** `/lcm gc --apply` and `/lossless-gc --apply` searched
again and took everything they found, also a session that was deleted after you had looked at the
list. Now they take only what the last list has shown, check each one again as before, and say how
many others there are. A list is good for one `--apply`, and is forgotten when the plugin is loaded again. Without one,
nothing is deleted. `/lossless-gc --session <id> --apply` names its session itself and needs no list.

**The report does not count a short message as a failure.** When no summary of a short text is shorter
than the text, it stays there whole. `/lcm report` and `/lossless-report` counted that as `level-3
fallback`, together with texts that were cut because the summarizer failed. Now they name it apart:
"1 short text kept whole, because no summary was shorter". What was recorded before the update still
counts as a fallback.
