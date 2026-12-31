---
"pi-lossless": patch
"lossless-core": patch
---

**A compaction in Pi no longer summarizes the text of the one before.** Pi stores that text as an
entry of the session, and the summarizer got it as if somebody had said it, up to twice
`summaryTokens` each time. Now it reads only what was said. Over 30 compactions with the real Pi and
a stand-in model that saved 3 of 109 requests, so it is mostly a little less input, and no content
that is told twice. It also keeps out what was left behind with `/tree`: until now, the text of a
compaction on the abandoned branch brought those messages back into a later summary (#113).
