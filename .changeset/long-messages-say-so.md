---
"pi-lossless": patch
"opencode-lossless": patch
"lossless-core": patch
---

**A summary says when it does not tell all of a long message, and the end of a long tool result is
read.** The summarizer gets 12,000 characters of a message by default. Until now they were always the
first ones, so an error at the end of a long tool result was in no summary, and the summary did not
say so. Two things are different:

- Of a long tool result it gets the first 8,000 and the last 4,000 characters. That is as much as
  before, so it costs the same. Of what you or the model wrote, it still gets the first 12,000.
- Lossless adds a line about the missing part to the summary itself, for example:

`[lcm:not-read characters 8,000 to 40,060 of 44,060: lcm_expand(entry_id: "…", char_offset: 8000) reads them]`

The model can use that call as it is. The line stays when summaries are merged: the five longest
messages by name, the others as a number. It costs about 50 tokens for each line, counted in
`summaryTokens`, and no request. Summaries that are stored already do not get it. A repair with
`/lcm heal --apply` or `/lossless-heal --apply` reads such messages whole, up to eight parts for one
summary, and then the line goes.
