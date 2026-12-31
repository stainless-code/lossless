---
"opencode-lossless": patch
"lossless-core": patch
---

**In OpenCode, the text of a compaction no longer grows, and Lossless comes back after a failure.**

What could happen:

- The text that stands for the older conversation grew with every compaction, without any failure.
  In a test with the real OpenCode and a stand-in model it had 700 tokens after the first
  compaction and 45,000 after the 14th, half of the window of that model. Nothing was lost, but
  every request carried it along. The cause: Lossless put the last compaction as a whole in front
  of the next one, with the newest messages that OpenCode adds to it word for word.
- When OpenCode had written its own summary once, for example after a `429`, Lossless left all
  later compactions of that session to OpenCode.

What is different now: each compaction makes its text new, from all summaries of the session, and
merges them when they become too many. In the same test it stays between 700 and 3,400 tokens over
30 compactions, and the model sees every message. A summary of OpenCode stays in front, whole, until
Lossless has summaries of all of its messages. After a failure that was the case at the next
compaction.

**What to do:** update, and start OpenCode again. There is no command to run. A session with such a
long text gets a short one at its next compaction. That one needs more requests than usual, because
it also summarizes the messages that were only carried along: 26 in the test, after 10 compactions.
After that it is 4 to 7 for each compaction there, where it was 1 before. Those summaries are what
keeps the text short.

Lossless still leaves a session alone when the provider compacts it itself, because there is no text
then. And when messages were said and compacted while the plugin was switched off, the text of
OpenCode for them stays, because the plugin has never seen them.
