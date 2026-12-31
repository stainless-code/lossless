---
"pi-lossless": patch
"opencode-lossless": patch
"lossless-core": patch
---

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
- A summary a little longer than `summaryTokens` keeps its text. Before, it was shortened to a
  line of 200 characters. Now that begins at twice the budget.
- When Pi has written its own summary, it stays in front of the later ones of Lossless, also when
  Lossless had summaries of a part of the same messages.

**Are your sessions concerned?** `/lcm status` in Pi and `/lossless-status` in OpenCode say so for
the open session, and how many messages it is. Pi also says it once when you open such a session.
OpenCode writes it once to the server output.

**What to run:** `/lcm heal --apply` in Pi, `/lossless-heal --apply` in OpenCode. It writes the
missing summaries again from the stored messages. This asks your model, so it costs money, and it
only happens when you start it. Without `--apply` the command says about how many requests it takes. A run has a budget, so a long session can need more than one. The
conversation itself still has the cut text until its next compaction, which then takes the
repaired summaries along.
