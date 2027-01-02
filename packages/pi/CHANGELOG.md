# pi-lossless

## 0.1.19

### Patch Changes

- 2d8bdf5: After a restart, a token count of the whole history is no longer taken for one of the shortened request.
  That happened when assembly was switched off for a request before the restart, or the plugin was not
  there, and could summarize anew too early.
- 5fcb379: **A fork in Pi begins with the summaries of the session that it was copied from.**

  Until now, `/fork`, `/clone` and `pi --fork` began with an empty store. So a fork of a long session sent
  the whole history with every request, until it had paid for the same summaries again. Now it takes over
  each summary whose messages are all in the fork. A fork of everything then goes on where the original
  session was, so the provider's cache can go on too. The original session is only read.

- 2277729: **Summaries that are paid for are no longer lost when Pi ends.**

  Pi writes summaries in the background. When it ended meanwhile, all of that pass was thrown away, also the
  parts that were finished, and the next start paid for them again. With `pi -p` in a long session that
  could happen with every call, without end. Now the finished parts are kept, and `pi -p` waits for the
  pass after its answer, for 20 seconds at most.

- 27b37de: The READMEs and the agent skills say the same as the new documentation, and link to it. Their examples and outputs are the tested ones from there. How the engine works inside, which the README of `pi-lossless` described, is in `docs/engine.md` of the repository.

## 0.1.18

### Patch Changes

- 46f2de9: **After a restart, a session whose old part was already summarized no longer sends all of it once more.**

  Until now, the first request after each start (`pi -c`, `/resume`, `/reload`) held the whole history,
  and only the next one was short again. In a recorded session that was 108,000 tokens instead of 43,000, almost
  none of them from the provider's cache. A session that fits only with its summaries could go over the
  model's window there. Now the store keeps what was sent last, and the first request begins with the same
  text, so the provider's cache can go on where it was.

  Also, after `/tree` the summaries of one branch can no longer stand in for other messages of another
  branch. That could happen when both had a message with the same beginning at the same place.

- 46f2de9: The size of a store counts the log beside it. `/lcm doctor` said "4 KB" for an open store of 724 KB.

## 0.1.17

### Patch Changes

- b50a9a6: The packages name the code of others that they contain, with its license, in `THIRD-PARTY-NOTICES.txt`:
  typebox in `opencode-lossless`, and Pi's patterns for overflow errors in `lossless-core` and `pi-lossless`.
  Both are under the MIT license, which asks for that.

## 0.1.16

### Patch Changes

- f812558: **`--apply` deletes only what was listed.** `/lcm gc --apply` and `/lossless-gc --apply` searched
  again and took everything they found, also a session that was deleted after you had looked at the
  list. Now they take only what the last list has shown, check each one again as before, and say how
  many others there are. A list is good for one `--apply`, and is forgotten when the plugin is loaded again. Without one,
  nothing is deleted. `/lossless-gc --session <id> --apply` names its session itself and needs no list.

  **The report does not count a short message as a failure.** When no summary of a short text is shorter
  than the text, it stays there whole. `/lcm report` and `/lossless-report` counted that as `level-3
  fallback`, together with texts that were cut because the summarizer failed. Now they name it apart:
  "1 short text kept whole, because no summary was shorter". What was recorded before the update still
  counts as a fallback.

- 8051779: The README says before the installation that summaries are paid model requests, roughly how
  many, and how to turn them off.

## 0.1.15

### Patch Changes

- 886e4d3: **A summary says when it does not tell all of a long message, and the end of a long tool result is
  read.** The summarizer gets 12,000 characters of a message by default. Until now they were always the
  first ones, so an error at the end of a long tool result was in no summary, and the summary did not
  say so. Two things are different:

  - Of a long tool result it gets the first 8,000 and the last 4,000 characters. That is as much as
    before, so it costs the same. Of what you or the model wrote, it still gets the first 12,000.
  - Lossless adds a line about the missing part to the summary itself, for example:

  `[lcm:not-read characters 8,000 to 40,060 of 44,060: lcm_expand_query({"entry_id":"…","char_offset":8000,"query":"rest","prompt":"What do characters 8,000 to 40,060 say?"})]`

  The model can make that call as it is, in Pi and in OpenCode. `lcm_expand_query` has the new option
  `char_offset` for it. The line stays when summaries are merged: the five longest
  messages by name, the others as a number and how to read them. It costs about 60 tokens for each
  line, counted in `summaryTokens`. The line itself makes no request, but following it does: a small
  reader asks the model of the session, usually two to six times for one call. In OpenCode,
  `lcm_expand` reads the same place without a request, with the same `entry_id` and `char_offset`. In a
  fork in OpenCode, the first call is refused, because the message belongs to the session it was forked
  from. The answer names the `lcm_expand` call that reads it there. Summaries that are stored already do not get it. A
  repair with `/lcm heal --apply` or `/lossless-heal --apply` reads such messages whole, and then the
  line goes. It reads up to eight windows for one summary. Where that is not enough, the line stays.

- 8187686: **A compaction in Pi no longer summarizes the text of the one before.** Pi stores that text as an
  entry of the session, and the summarizer got it as if somebody had said it, up to twice
  `summaryTokens` each time. Now it reads only what was said. Over 30 compactions with the real Pi and
  a stand-in model that saved 3 of 109 requests, so it is mostly a little less input, and no content
  that is told twice. It also keeps out what was left behind with `/tree`: until now, the text of a
  compaction on the abandoned branch brought those messages back into a later summary (#113).

## 0.1.14

### Patch Changes

- 92336fc: A damaged store no longer makes the first start into a long session take up to a minute longer. That
  its list of files is damaged is found once, and not again for every message with a file. After a
  rollback that failed, nothing more is written in that call. The links of files that such a start leaves out do not come
  back later, but the messages do not need them to be searched and read.
- 5404d97: **A long Pi session no longer loses its older messages, and one that has gets them back.**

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

## 0.1.13

### Patch Changes

- f0f5eae: Installing Lossless into a long session no longer stops Pi for seconds. Every message was
  written to the disk on its own while Pi waited. Now they are written 500 at a time. In a
  session of 2,000 messages, the first start took 10.4 seconds until the model was asked, and
  takes 0.7 seconds now.

  A damaged part of a store no longer holds up what comes after it. When the store cannot note
  which file a message shows, the message is stored without that, and Pi says once that the
  store may be damaged.

## 0.1.12

### Patch Changes

- af0eece: An export now says which messages are marked as undone, and an import marks them again. Before, all marks were lost, so after an import in OpenCode the model could be told what somebody had taken back, and a search found it.

  - An import into the session that the file came from also looks at that session, since it can have gone on after the export. In OpenCode that is its history since the last compaction.
  - In OpenCode, send a prompt between an undo and the export, since the marks are written shortly after it. An import into a new session brings messages without a mark back as if nobody had undone them. If some are marked, its answer says how many.
  - A file from an older version does not have the marks. The import then marks only what the session proves, and says in its answer that others can be missing.
  - Older versions can read the new files. They leave the marks out, as before.

## 0.1.11

### Patch Changes

- a5d4f87: A search over past sessions reaches the 300 newest ones, instead of 20, and still ends after 1.5 seconds. It asks the index of all of them first. Then it reads the text itself in the newest 20, for a part of a longer word. It reads the text of the others too, for as long as there is time, when the index found nothing but earlier searches for the same words, or when the query is in Chinese, Japanese, Korean, Thai or another script in which the index often misses a word.

  **OpenCode:** the scope `sessions` finds sessions of the same project only, as it does in Pi. Until now it found those of every project. Worktrees and clones of a repository are one project. A session whose project OpenCode cannot tell, such as a deleted one, is left out and counted in the answer. The scope `all_sessions` still searches everything.

  The answer says how many sessions were not searched, and in how many only the index was asked, so "No matches" is not claimed for text that was not read. It also says how to go on.

  For code that uses `lossless-core` directly: `searchSessions` answers `stopped`, `readInFull` and `textStopped` instead of `truncated`, and `listSessions` lists every session unless it gets a `limit`. `walkSessions` and `sessionWalkNotes` are new.

- 8a4bf5a: A `pattern` of `lcm_grep` takes `\p{L}`, `\p{Script=Han}` and `\u{1F600}`. Until now it read them as plain text and found nothing. An emoji counts as one character.
- 0e1dea5: `include_removed` works for `lcm_grep` over past sessions too. A page of a `pattern` search that ran out of time says which `offset` to go on with. In the ready-made Pi program, a match in front of the place where a pattern gets stuck is no longer lost.
- 1084863: `lcm_grep` finds words in Chinese, Japanese, Korean and Thai, and a part of a name, such as `RefreshGuard` in `tokenRefreshGuard`. The search index splits text only at spaces and punctuation, so such a query found nothing. After the last match of the index, the words are now looked up in the text itself, the newest messages first. The answer lists these matches separately. It also finds text after the first 100,000 characters of a message, where the index ends.

  This works in a session, in one summary, for one tool, and over earlier sessions, in Pi and in OpenCode. It ends after one second, or with the time a search over sessions has. The answer then says that it is not complete, and in one session also how to go on, when the dates of the messages allow it.

  For code that uses `lossless-core`: `searchSessions` looks into the text only when it gets `redact`. Such hits carry `inText`.

- 50c30e3: `lcm_grep` no longer tells whether a guess at a part of a masked secret is right. The secret was masked in the answer, but what a search found, its order and its count could still depend on it. Now they come from the text outside the mask.

  - A `query` still lists the best match first. The rank is counted from visible text, so the order can differ a little from before.
  - In a session with very many matches, the answer says "of more than 20" instead of an exact number, and an older message with a masked secret can come last.
  - `NEAR` leaves out messages with a masked secret.
  - A `pattern` sees the masked text only. It takes longer in large sessions, because all of the text is masked first.

  How long a search takes can still differ in very large stores. Masking is not a lock either: the store on disk holds the text as it was.

- 210eea4: A summary of messages you have undone no longer goes to the model. That could happen after an undo in OpenCode and after `/tree` in Pi, when the summary was already written. New summaries leave such messages out too. If the messages come back, nothing of them is missing.

## 0.1.10

### Patch Changes

- 9210c11: Old messages are replaced again on Node 22.19, Node 23 and Node 24.0 to 24.6. Since the last releases, Pi paid for summaries there and never used them, and the extension failed with "column index out of range". OpenCode was affected only where its SDK runs on such a Node. The `opencode` program brings its own runtime and was not.

## 0.1.9

### Patch Changes

- 6e13104: On a Mac, `/lossless-backup` in OpenCode and `/lcm backup` in the ready-made Pi program work again instead of failing with "output file already exists". After a full disk, gc no longer takes a store for just used because it only looked into it.

## 0.1.8

### Patch Changes

- e9ff33d: Long sessions get smaller when they should, `lcm_grep` finds more, and `/lcm gc` is safe to use again. Update and go on with your sessions. You do not have to set anything, and the update deletes nothing.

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

## 0.1.7

### Patch Changes

- 96b55d9: Compact faster. A pass asked for its summaries one after another, so a long session kept sending its full history until the last answer arrived. Up to four now run at once, both the first-level summaries and the groups that condense them. In a simulation with latencies taken from real OpenCode sessions, a pass of 19 first-level summaries went from about 17 minutes to about 7, with the same number of calls and the same tree.

  The token budgets still apply: a call that might not fit next to the ones in flight waits for their real cost instead of being refused. If the calls in flight cost more than estimated, the pass budget can be overshot by up to four calls instead of one. If a call fails while others are running, with a rate limit, a timeout, an unavailable provider or an error the summarizer cannot name, it is asked again alone before any fallback model is tried, and the rest of that pass runs one call at a time. That pass records one `summarizer-serialized` metric row, and the report counts them by cause. When a provider is down, a pass can try up to four more summaries than before until it gives up.

  Fix a pass that never ended. When two live passes condensed the same summaries, the second one repeated its group forever, because the first one's row stays hidden until it commits. It now stops, uses what it has, and records `condensation-stalled` with the reason `claimed`. No config key or migration changes.

## 0.1.6

### Patch Changes

- f11d9b7: Keep what a session learns about a model with that model. The token calibration and the context window a provider states in an overflow error were both stored under the model the session started with. After a mid-session switch, a smaller model's limit could cap the larger one, now and each time that session was reopened, and the two models' counts were mixed into one ratio. Each model now has its own, compaction and the `/lcm` commands use the one of the model in use, and switching back restores it. A resumed session also keeps its stored ratio until it has three new samples to judge by, and a new session no longer takes Pi's own first estimate for a measurement, which delayed its calibration. Values an earlier version stored under the wrong model are not repaired.

  Read occupancy correctly when Pi has no measured count for the context on hand. After an automatic retry, and with a provider that reports no usage, Pi estimates the full history, which held a compacted session near its uncompacted size. After a failed request, Pi still reports the last one that worked, which could make the full history look small. A compacted session now uses the estimate of what it sends in both cases, and a smaller count left by a compacted request no longer stands in for the full history. The first turn after `/tree` follows the same rule, because the count on the new branch may have measured either.

  `/lcm status`, `doctor` and `diagnose` no longer describe the previous session's projection when a session starts without a shutdown before it. No config key, migration or metric schema changes.

## 0.1.5

### Patch Changes

- 2516b70: Read occupancy from the context Pi sends after a compaction. The stale-report guard compared Pi's token count, which measures the compacted projection, with an estimate of the full history it replaced. Past a certain size the guard took the real count for a leftover from another process and used the estimate, so a compacted session could report more than 100% on every turn, rebuild its projection each time, and start summarizer passes early. One observed session reported 122% while the provider measured 11%. The estimate now covers the projection while the pin still matches the messages, the model and the window. When a pin is dropped or cleared, the turn that returns to the full history uses the estimate instead of the projection's smaller count, so a switch to a smaller window no longer reads as nearly empty, and neither count is sampled for calibration. No config key, migration or metric schema changes.

## 0.1.4

### Patch Changes

- e4d21ef: Load on Bun without a transpiling loader. The diagnose bundle's host version lookup imported `findPackageJSON` from `node:module`, which Bun does not export, so importing `lossless-core` on Bun, or compiling `pi-lossless` into a Bun executable, failed with a `SyntaxError` before any code ran. The lookup now walks `node_modules` itself. Pi's own extension loader hid the gap, so a normal Pi install was not affected. Bun 1.4.0 is the oldest version that works, because the store needs `node:sqlite`. No config key, migration or metric row changes.

## 0.1.3

### Patch Changes

- 470a7b7: Verify file bytes and sha256 against the linked message text before inserting file rows on import. A repeated entry id with different text, or a file row whose text differs from the stored message, also refuses the import without writing. Existing rows stay untouched.
- 470a7b7: Signal a watermark miss on the ingest path. A full rescan now writes one `ingest-rescan` metric row and, in interactive sessions, one UI warning. Empty entries stay silent and ingest behavior is unchanged.
- 470a7b7: Add a mechanical tier for noisy tools. Name tools in `mechanicalTools` in summarizer-config, `/lcm` config, or the OpenCode plugin options. Their spans compact into deterministic `mechanical` leaves with zero summarizer spend at compaction time. Every message stays stored verbatim and covered, so the integrity coverage check passes, and heal re-derives a skipped leaf from provenance on demand. There is no ingest filtering.
- 470a7b7: Report orphan sidecars in doctor. `integritySnapshot` now lists sidecar files and stale `wal` and `shm` files with no live session (`.sqlite` by default, `.db` for Pi). `checkIntegrity` reports them as a read-only `orphan-sidecar` finding through `lcm doctor` and the diagnose bundle. Report only. Deletion stays manual.
- 470a7b7: Upgrade recall search. `lcm_grep` takes `role`, `date_start`/`date_end`, and `tool_name` filters. Role and time are SQL predicates on the stored columns with a covering index. Tool scope is an FTS rewrite against `[tool:Name]` markers with no new table or index. `lcm_expand` takes an `anchor` entry id that centers the listing window with edge clamping. The recall manifest and the retrieval brief order by stop-word stripped query-word overlap over summary headers. A read-only files view lists each linked file once with an incomplete-coverage flag and a `large-inline` mark. No migration and no new writer.
- 470a7b7: Add a read-only static sidecar dump. `/lcm dump` and `/lossless-dump` open the session sidecar `queryOnly` and reuse the recall views and metric rows. The dump redacts displayed seams, labels removed rows, and reports old generations as named skips. Output is capped at 16 KB.
- 0c70748: Ask providers for a whole number of tokens. A leaf target was half of the calibrated chunk budget, so it was fractional whenever that budget was odd, and a provider that validates `max_tokens` as an unsigned integer rejected the call with a 422. The ladder then stored the deterministic truncate: in one week of Pi sessions that was 1,315 of 5,358 summaries, with 540 rejected calls naming values such as `max_tokens: 5543.5`. The request builder now rounds to nearest, never below one, and treats a non-finite budget as that floor, before the reasoning headroom is added. Integer budgets produce the same request as before. No config key, migration or metric row changes.

## 0.1.2

### Patch Changes

- de419eb: Ship a versioned Intent skill with each package (`skills/<name>/SKILL.md` in the published tarball): install, command and recall vocabulary, config essentials, and common mistakes, stamped with the package version on release. Adds `skills` to each package's published files and validates skills on publish and in CI.

## 0.1.1

### Patch Changes

- 6748df1: Refresh every external dependency to its newest published version: Vite+ 1.4.0 and Vitest 5.0.5, TypeScript 7.0.2, `@types/node` 26.6.5, `@changesets/cli` 3.0.3, Pi 1.4.0, OpenCode 2.1.4, Typebox 1.4.3, Blume 2.2.5, and Bun 1.4.4. Pi host packages now use the `*` peer range its package guide documents for packages the host supplies.
- 6748df1: Derive the heal source window from the summary target instead of clipping every source message at a fixed 3,000 tokens. The window is clamped to the summarizer request budget and has an explicit `healSourceTokens` override in Pi and OpenCode. A leaf that exceeds one window is mapped through up to eight exact windows and reduced once, so a large tool result can become clean without one enormous prompt. A source beyond the bounded plan is blocked without another model call, while a mechanical node gets one improvement. Heal reports now separate clean repairs from improvements and record source-blocked nodes.
- 6748df1: Add per-node summary timing, session-correlated engine rows, and adapter-routed metrics. OpenCode now writes engine and summarizer rows to its sidecar log, exposes the summarizer call and pass budgets, marks character-derived usage as estimated, and reports summary latency, cap outcomes, and abandoned rows. Add persistent summary quality: clean, clipped, mechanical, and derived. Existing stores migrate to generation 2, and a failed parent stays visible as derived. Add a bounded heal command in both adapters. It finds tainted summaries and their ancestors, re-derives them from stored source bottom-up, rejects another mechanical result, and supports a dry run. A heal owns its store connection so a plugin reload cannot finalize it, and one session allows one heal at a time. Mechanical work runs before a clipped retry, so a bounded run keeps making progress.

## 0.1.0

First release.
