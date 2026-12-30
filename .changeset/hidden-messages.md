---
"lossless-core": patch
"pi-lossless": patch
"opencode-lossless": patch
---

Show every message that has a summary. Versions up to 0.1.6 could write a summary around messages that it does not hold, and so could two passes side by side. Only the outer summary was sent, so the model saw neither those messages nor their own summary. Now both are sent. That works in every store as soon as it is opened: nothing is rewritten or deleted, and it costs no summary call.

A summary replaces only the messages it really holds. Before, its first and last message decided.

A message in the middle of an old summary that never got a summary of its own gets one in the next pass.

When Pi compacts while a pass is still running, or cuts through the middle of a summary, the text it keeps now covers every message it removes. Before, messages that only the running pass or only that summary held could be missing. What the running pass had stored is kept, even if that pass fails later.

In OpenCode, a compaction checks that every message it removes has a summary, not only the last one. `/lossless-pass` no longer reports a failure when there is nothing left to summarize.

Reading the summaries of a very long session is faster: 2 ms instead of 836 ms with 20,000 messages. The store gets an index for it when it is opened.
