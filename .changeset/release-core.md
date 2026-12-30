---
"lossless-core": minor
---

Everything that is new in Pi and OpenCode, in detail. The changelogs of `pi-lossless` and `opencode-lossless` have the short version.

**Replacing old messages**

- Ready summaries replace exactly the messages they hold, at the swap line. In a plain chat the old part grew by one turn before its summaries were ready, so they never matched it. In Pi 1.12 with a 128,000-token window and 45 turns of one request each, the old part is now replaced once, at 73% of the window, with 23 summary calls. Before, it was never replaced, with 30 calls, and Pi compacted by itself at 87%.
- That also works after the host's own compaction cut through a summary. Before, nothing was replaced for the rest of the session, while passes went on.
- A summary counts only for the messages it really holds. Versions up to 0.1.6, and two passes side by side, could write a summary around messages it does not hold, and only that summary was sent. New summaries no longer do that, and of old ones both are sent. That works in every store as soon as it is opened, and costs no summary call. A message in the middle of an old summary that never got its own gets one in the next pass.
- When Pi compacts while a pass is running, the text it keeps covers every message it removes. What the running pass had stored is kept, even if that pass fails later.
- A message that Pi kept after its compaction is no longer sent next to a summary that holds it.
- After three passes without a replacement, the next pass waits ten minutes. Before, a summarizer that kept failing was asked again on every turn.
- After a restart, a session uses its stored summaries sooner. In OpenCode, the plugin estimates the full history then. It took the token count of the last, shortened request before: 70,000 tokens were sent and counted as 23,000.
- A message with a NUL character is read whole. Node 22 reads such a text only up to the NUL, so a summary was made without the rest of it.
- Reading the summaries of a very long session takes 2 ms instead of 836 ms with 20,000 messages. The store gets an index for it when it is opened.

**Order of messages in OpenCode**

- The first request after an install stores the earlier turns in their place. Before, they went behind the later ones, and one summary could mix turn 36 with turn 30. Results of parallel tool calls and late answers are put in place the same way.
- A store in the wrong order is put right at the next request. Summaries that mixed two places are dropped and written again. What the host's last compaction left out stays as it was stored. A `history-arranged` row in the metrics counts what was stored, moved and dropped.
- A compaction checks that every message it removes has a summary, not only the last one. `/lossless-pass` no longer reports a failure when there is nothing left to summarize.

**Search**

- With `summary_id`, every match in that summary is found. Pages neither repeat nor skip a hit, also when an answer has no room for all hits of a page.
- A slow regular expression ends after one second, also in the middle of a message, and the answer says how to go on. Following `after` no longer skips the message in which the time ran out. On Bun, a pattern that can take long runs in a process of its own, because Bun cannot end every pattern.
- A search across sessions looks at the newest 20 within its 1.5 seconds. With more than 200 sessions, the newest could be missing.
- In Pi, a message keeps the date it was written, so `date_start` and `date_end` find messages from before the install. Dates in an existing store are corrected when its session is opened.
- In OpenCode, messages that were undone get a mark, and a search leaves them out unless `include_removed` is set. Only what OpenCode reports as undone gets the mark, so messages undone before this version are still found.
- In OpenCode, `lcm_expand` with an `id` lists at most about 30,000 characters. It could put 500,000 into the session. With `anchor` and an `offset`, the page begins at the offset.

**Masking**

- Text is masked where it leaves for a model: older summaries, the summary Pi made before, older OpenCode checkpoints, file descriptions and error texts too. Text is masked before it is cut, so no piece of a key is left at a cut. A summary that already holds such a piece keeps it.
- New: the password in an address such as `postgres://user:password@host`, `Authorization: Basic`, secret keys of Stripe, tokens of GitLab, temporary keys of AWS, a private key without its end, and an env value with a comma. Placeholders such as `$DB_PASSWORD` stay as they are.
- Masking takes the same short time for any text. A tool result of 100 kB such as `key_key_key_…` kept the agent waiting for three seconds.
- The store keeps the original text, as before.

**Commands**

- `/lcm gc` deletes a store only when it knows that the session file is gone. It took every session as gone whose file was not under `~/.pi/agent/sessions`. A store now names its session file. Stores that no session has opened since version 0.1.6 name none and are kept. So is every store in doubt. The store of a session without a file, as with `--no-session`, goes after 30 days without use, as before. The Pi README lists these cases.
- `/lossless-gc` asks OpenCode about each session, and keeps the store when OpenCode has the session or cannot say. A store now carries the mark of its OpenCode database, from the next time its session is used. Without that mark, or with another one, it stays. `--session <id> --force --apply` deletes such a store, but never one whose session OpenCode still has. An export gets its name only when it is whole, and the answer says for each store why it stays.
- A backup is complete, also while another connection reads the store, and never replaces an existing file. Two at the same moment to one path leave one whole copy.
- `/lcm` without a word is `/lcm status`, and an unknown word gets the list of subcommands. `/lcm report` counts one session, `--all` counts every session in the log.
- Both write one export for each store. An import refused the old file with several stores, or put all sessions into one.
- `/lcm status`, `/lcm doctor` and `/lcm diagnose` measure against the smaller window when a provider named one.
- Doctor and diagnose name only files that are left from a store that is gone or from a backup that was stopped. They called the store of every other session an orphan.
- `/lcm heal` and `/lossless-heal` leave out the tool output that `mechanicalTools` keeps from the model.
- The table "Cache economics" in `/lcm report` has the right headings.
- In OpenCode, `summarizer` also takes `"provider/model#variant"`. If OpenCode does not list the model or the variant, the server output says so once, and the model of the session is used.

**Several processes**

- Opening a store in several processes at once no longer fails with "database is locked" or "trigger messages_ai already exists".
- A pass that a crash cut off no longer blocks later ones. A pass that was taken for dead can no longer store a summary for the wrong messages.

**For code that uses `lossless-core` directly**

- `retentionPlan` replaces `retentionCandidates`.
- `applyContextPolicy` takes `rowsOf` and `holders` in place of `spanBounds`. `LcmStore` provides both. A `kick` names `waitingFrom`, the entry to count failed passes by.
- `checkIntegrity` and `integritySnapshot` take no options.
- `SESSION_HEADER_CAP` is gone, `scanRows` also answers `skipped` and `cutEntryId` and counts only rows it searched to their end, and `sessionsForScope` answers `refs` and `unread`.
