---
"pi-lossless": patch
"opencode-lossless": patch
"lossless-core": patch
---

**A long Pi session no longer loses its older messages, and one that has gets them back.**

What could happen: from about the seventh compaction on, the model saw only a part of the
conversation, without any failure and without a word about it. In a test with the real Pi and a
stand-in model it saw 18 of 55 messages after 11 compactions. `/lcm status` did not show it, and
`/lcm heal` could not repair it. Since version 0.86, Pi begins a session with a system message.
Lossless does not store that one, but looked for it as the start of the session. Without a start,
it put each new summary behind the old ones, never merged them, and cut the text in the middle
when it became too long.

Since when: every published version of `pi-lossless` does this with Pi 0.86.0 (19 September 2026)
or newer. `opencode-lossless` is not concerned.

**What to do:** update, and start Pi again. Every message is stored, and the next compaction makes
the summary from all of them, without a command. In the same test it saw 65 of 65 after it. Only a
session that also has cut text, see below, needs `/lcm heal --apply` for those messages.

**What it costs:** Lossless now also summarizes older messages that never got a summary. How many
that are depends on the session:

- The session above, which Lossless had seen from its start: 8 requests at that compaction instead
  of 4, then 4 again.
- Lossless installed late, into a session of 300 messages: 25, 25, 25 and 36 requests at the first
  four compactions, 111 in all with about 300,000 tokens of input. Then 5 or 6.
- A fork of a session of 35 messages: 14 requests at the first compaction instead of 6.

- The same test now runs over many compactions with every change to Lossless. Over 30 of them the
  summary stays between 300 and 1,600 tokens.
- A summary that Pi has written by itself, also a long one, stays in front, whole, until Lossless
  has summaries of all of its messages. It makes the missing ones along with the next compactions,
  up to 32 requests for each compaction in all, plus those that merge them. Then they take its place.

**A summarizer that fails no longer costs the model part of the conversation.**

What could happen: when your model gave no answer for a part of a long conversation, for example
after a `429`, Lossless put cut text in the place of the missing summary, about 2,000 characters
of a whole part. The compaction went ahead, and the model saw nothing of most messages in that
part. In a test with 24 long messages, 5 were left. In Pi it also happened when no model answered
at all, and then none were left. The cut text never went away by itself. Nothing was deleted: every
message was stored, and the model could still find it with the search tools, but only if it had
the idea to look.

Every published version up to this one does this: `pi-lossless` since 0.1.0, `opencode-lossless`
since 0.1.1.

What is different now:

- Cut text is never used in the place of a summary. The summaries that are whole are kept, and Pi
  or OpenCode writes its own summary for that compaction. Tools that you have put into
  `mechanicalTools` are still shortened, as you asked for.
- Once OpenCode has written its own summary, Lossless leaves all later compactions of that session
  to OpenCode, as before. That can happen more often now, after a `429` for example. The messages
  are still stored, and the search tools still find them. #111 is about that.
- A summary a little longer than `summaryTokens` keeps its text. Before, it was shortened to a
  line of 200 characters. Now that begins at twice the budget.

**Are your sessions concerned?** `/lcm status` in Pi and `/lossless-status` in OpenCode say so for
the open session, and how many messages it is. Pi also says it once when you open such a session.
OpenCode writes it once to the server output.

**What to run:** `/lcm heal --apply` in Pi, `/lossless-heal --apply` in OpenCode. It writes the
missing summaries again from the stored messages. This asks your model, so it costs money, and it
only happens when you start it. Without `--apply` the command says about how many requests it
takes. A run has a budget, so a long session can need more than one. The conversation itself still
has the cut text until its next compaction, which then takes the repaired summaries along. Not in an
OpenCode session in which OpenCode has written its own summary: there only the search tools read
them, and the command says so before it costs anything.
