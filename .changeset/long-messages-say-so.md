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

`[lcm:not-read characters 8,000 to 40,060 of 44,060: lcm_expand_query({"entry_id":"…","char_offset":8000,"query":"rest","prompt":"What do characters 8,000 to 40,060 say?"})]`

The model can make that call as it is, in Pi and in OpenCode. `lcm_expand_query` has the new option
`char_offset` for it. The line stays when summaries are merged: the five longest
messages by name, the others as a number and how to read them. It costs about 60 tokens for each
line, counted in `summaryTokens`. The line itself makes no request, but following it does: a small
reader asks the model of the session, usually two to six times for one call. In OpenCode,
`lcm_expand` reads the same place without a request, with the same `entry_id` and `char_offset`. In a
fork in OpenCode, the first call is refused, because the message belongs to the session it was forked
from. The answer names the `lcm_expand` call that reads it there. Summaries that are stored already do not get it. A
repair with `/lcm heal --apply` or `/lossless-heal --apply` reads such messages whole, and then the
line goes. It reads up to eight windows for one summary. Where that is not enough, the line stays.
