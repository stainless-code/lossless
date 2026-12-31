---
"deepseek-lossless": minor
---

**First version: Lossless for the DeepSeek harness (`dsh` 0.4.0-rc.2).**

- Stores every message of a session, word for word, in one SQLite file per session.
- Gives the harness the summaries it compacts with. When one is missing, the harness writes its own,
  as without the plugin.
- Summarizes old messages ahead of time, so that a compaction hardly waits.
- Gives the agent `lcm_grep`, `lcm_describe`, `lcm_expand` and `lcm_expand_query` to read what a
  compaction took out, and you `/lcm status`, `export`, `import` and `gc`.

**A long session costs more with it,** because the summaries are paid model requests. The README says
how much, and which setting makes it cheaper. It was not tried with a real model yet.
