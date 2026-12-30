---
"pi-lossless": patch
---

Long sessions get smaller when they should, `lcm_grep` finds more, and `/lcm gc` is safe to use again. Update and go on with your sessions. You do not have to set anything, and the update deletes nothing.

**What is better**

- Summaries replace old messages in time. In a plain chat that could fail for the whole session, while it went on paying for new summaries. After a compaction by Pi it could stop for good.
- The model gets every message, or a summary that holds it. Some older summaries hid messages from the model. They show up again without a new summary call.
- With Node 22, a tool result with a NUL character reached the summary only up to that character. Now all of it does.
- `lcm_grep` finds every match inside one summary, and a search across sessions always begins with the newest. A search with a pattern that would never end now stops after about a second and says so.
- More keys and passwords are masked before text goes to a model. The README lists what is not caught.
- A backup is complete, also while another process uses the store.

**What changes for you**

- `/lcm` shows the status. `/lcm report` counts this session only, and `/lcm report --all` counts every session.
- A backup never replaces an existing file.
- `PI_CODING_AGENT_DIR` and `--agent-dir` also move the stores, the metrics and `lcm.json`. Files that are only in `~/.pi/agent` stay in use.

**`/lcm gc` is safe again**

Up to version 0.1.7, `/lcm gc --apply` could delete the store of a session that still exists, for example one started with `--session-dir`. Now it deletes a store only when it knows that the session file is gone, and it writes an export of each store first. If it isn't sure, it keeps the store and says why. Stores that you haven't opened since this update stay too, so old leftovers don't go away by themselves. The store of a session without a file, as with `--no-session`, goes after 30 days without use, as before.

The changelog of `lossless-core` lists every change in detail.
