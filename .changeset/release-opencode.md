---
"opencode-lossless": patch
---

Long sessions get smaller when they should, the `summarizer` option works, and `/lossless-gc` is safe to use again. Update and go on with your sessions. The update deletes no messages.

**Look at this first**

If you have set `summarizer`, your summaries now come from that model, and so does their cost. Until now the option had no effect, and the model of the session wrote them. An option the plugin does not know, or a model OpenCode does not have, is now named in the server output.

**What is better**

- Summaries replace old messages in time. In a plain chat that could fail for the whole session. After a restart, the plugin took a long session for a small one and sent all of it.
- The model gets every message, or a summary that holds it. Some older summaries hid messages from the model.
- You can install the plugin in a session that is already long. If an older version stored such a session in the wrong order, the next request puts it right. That can cost some summary calls, once.
- `lcm_grep` no longer finds messages you undo from now on, unless it is asked for them with `include_removed`.
- More keys and passwords are masked before text goes to a model.
- A backup is complete, also while another process uses the store, and never replaces an existing file.

**`/lossless-gc` is safe again**

Up to version 0.1.5, `/lossless-gc --apply` deleted every store that was not used for 30 days. Now it deletes a store only when OpenCode had its session and no longer has it, and it writes an export of each store first. If it isn't sure, it keeps the store and says why. That includes stores of another OpenCode database and those whose session you haven't used since this update, so old leftovers don't go away by themselves. `/lossless-gc --session <id> --force --apply` deletes one of them.

The changelog of `lossless-core` lists every change in detail.
