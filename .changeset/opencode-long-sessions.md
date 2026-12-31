---
"opencode-lossless": patch
"lossless-core": patch
---

**In OpenCode, the text of a compaction no longer grows, and Lossless comes back after a failure.**

**It costs more requests per compaction and makes every later request shorter.** Measured with the
default settings (20,000 tokens kept word for word), the real OpenCode and a stand-in model:

- Until now, every compaction after the first made all later requests about 24,000 tokens longer.
  After the sixth, the text had 124,000 tokens. Now it stays under 2,000.
- For that, every compaction after the first makes 17 to 20 more requests to your summarizer, with
  about 30,000 more tokens of input. The first one costs the same as before, so a session with only
  one pays nothing more.
- When it is cheaper in all, calculated with the session's own model as summarizer: about 20 requests
  after the second compaction when cached input costs a tenth of the normal price, about 100 with
  `deepseek-flash`, where it costs a fiftieth. After the third it is about 5 and 25.

What could happen:

- The text that stands for the older conversation grew with every compaction, without any failure.
  Nothing was lost, but every request carried it along. The cause: Lossless put the last
  compaction as a whole in front of the next one, with the newest messages that OpenCode adds to
  it word for word.
- When OpenCode had written its own summary once, for example after a `429`, Lossless left all
  later compactions of that session to OpenCode.

What is different now: each compaction makes its text new, from all summaries of the session, and
merges them when they become too many. In a test of 30 compactions with shorter messages it stays
between 700 and 3,400 tokens, and the model sees every message. When OpenCode writes its own summary
from now on, for example after a failure, it stays in front, whole, until Lossless has summaries of
all of its messages. In the tests that was the case at the next compaction.

**What to do:** update, and start OpenCode again. There is no command to run. A session with such a
long text gets a short one at its next compaction. That one needs more requests than usual, because
it also summarizes the messages that were only carried along: 26 in the test with shorter messages,
after 10 compactions.

A session that Lossless had already left to OpenCode gets it back at the next compaction. But the
last summary that OpenCode wrote there stays in front of the text for good. It does not grow. Lossless
cannot tell afterwards whether it had stored everything that this summary tells of, so it does not
throw it away.

Lossless still leaves a session alone when the provider compacts it itself, because there is no text
then. And when OpenCode has compacted a session while the plugin was switched off, its text stays, with
the messages that it kept, because the plugin cannot know what it has missed.

Also new: what OpenCode puts beside the conversation is stored and summarized too, that is, notes
from plugins, skills and shell commands of the user. Until now a compaction dropped it, and no
summary told of it.
