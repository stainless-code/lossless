# deepseek-lossless

## 0.1.0

### Minor Changes

- 5c6db2a: **First version: Lossless for the DeepSeek harness (`dsh` 0.4.0-rc.2).**

  - Stores every message of a session, word for word, in one SQLite file per session.
  - Gives the harness the summaries it compacts with. When one is missing, the harness writes its own,
    as without the plugin.
  - Summarizes old messages ahead of time, so that a compaction has less to wait for.
  - Gives the agent `lcm_grep`, `lcm_describe`, `lcm_expand` and `lcm_expand_query` to read what a
    compaction took out, and you `/lcm status`, `export`, `import` and `gc`.

  **A long session costs more with it,** because the summaries are paid model requests. The README says
  how much, and which setting makes it cheaper. It was tried with a real model once, in one made-up
  conversation with `deepseek-flash`. The README says what came out, and what that does not show.
