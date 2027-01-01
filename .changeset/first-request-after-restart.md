---
"pi-lossless": patch
---

**After a restart, a session whose old part was already summarized no longer sends all of it once more.**

Until now, the first request after each start (`pi -c`, `/resume`, `/reload`) held the whole history,
and only the next one was short again. In a recorded session that was 108,000 tokens instead of 43,000, almost
none of them from the provider's cache. A session that fits only with its summaries could go over the
model's window there. Now the store keeps what was sent last, and the first request begins with the same
text, so the provider's cache can go on where it was.

Also, after `/tree` the summaries of one branch can no longer stand in for other messages of another
branch. That could happen when both had a message with the same beginning at the same place.
