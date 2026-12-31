---
"pi-lossless": patch
"opencode-lossless": patch
"lossless-core": patch
---

**A summary says when it does not tell all of a long message.** The summarizer reads only the first
12,000 characters of a message by default, so what stands behind them is in no summary. That was so before,
but the summary did not say it. Now Lossless adds a line itself, for example:

`[lcm:not-read 32,060 of 44,060 characters: lcm_expand(entry_id: "…", char_offset: 12000) reads the rest]`

The model can use that call as it is. The line stays when summaries are merged: the five longest
messages by name, the others as a number. It costs about 50 tokens for each line, counted in
`summaryTokens`, and no request. Summaries that are stored already do not get it. A repair with
`/lcm heal --apply` or `/lossless-heal --apply` reads such messages whole, up to eight parts for one
summary, and then the line goes.
