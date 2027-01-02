# opencode-lossless

## 0.1.17

### Patch Changes

- 27b37de: The READMEs and the agent skills say the same as the new documentation, and link to it. Their examples and outputs are the tested ones from there. How the engine works inside, which the README of `pi-lossless` described, is in `docs/engine.md` of the repository.

## 0.1.16

### Patch Changes

- b50a9a6: The packages name the code of others that they contain, with its license, in `THIRD-PARTY-NOTICES.txt`:
  typebox in `opencode-lossless`, and Pi's patterns for overflow errors in `lossless-core` and `pi-lossless`.
  Both are under the MIT license, which asks for that.

## 0.1.15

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

## 0.1.14

### Patch Changes

- 40966c9: **In OpenCode, no message is lost when an older version of the plugin runs in between.** The case is
  rare: OpenCode compacted a session while the plugin was off, so its summary stays in front of the
  text. Then version 0.1.12 made a compaction, and then this version again. 0.1.12 does not note that
  older text, so it was taken for text of the plugin itself and dropped, with the messages from the
  time off. Now the plugin remembers it.

  Better still, do not go back to 0.1.12 in such a session: each of its compactions adds to the text in
  front, and that part stays. In a test it had about 10,000 tokens after one of them and 17,000 after two.

## 0.1.13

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

- 7a117a6: **In OpenCode, the text of a compaction no longer grows, and Lossless comes back after a failure.**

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

## 0.1.12

### Patch Changes

- 1900e92: **Version 0.1.11 did not load: the engine was missing in the package.** OpenCode could not start the
  plugin, with `Cannot find package 'lossless-core'`. Nothing that is stored was touched. Update to this
  version. Every package is now loaded in an empty folder before it is published, so one like this cannot
  go out again.

## 0.1.11

### Patch Changes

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

- fba77b5: Two sessions no longer share a file when an API client has given them ids that look alike, such
  as `ses.a` and `ses_a`, or, on macOS and Windows, `sesA` and `sesa`. Existing files are still
  found under their old names, and the ids that OpenCode makes itself keep theirs. Two sessions
  that an older version has put into one file stay there together.

## 0.1.10

### Patch Changes

- af0eece: An export now says which messages are marked as undone, and an import marks them again. Before, all marks were lost, so after an import in OpenCode the model could be told what somebody had taken back, and a search found it.

  - An import into the session that the file came from also looks at that session, since it can have gone on after the export. In OpenCode that is its history since the last compaction.
  - In OpenCode, send a prompt between an undo and the export, since the marks are written shortly after it. An import into a new session brings messages without a mark back as if nobody had undone them. If some are marked, its answer says how many.
  - A file from an older version does not have the marks. The import then marks only what the session proves, and says in its answer that others can be missing.
  - Older versions can read the new files. They leave the marks out, as before.

- ec95a72: A summarizer that never answers holds up an OpenCode turn for two waits instead of up to eight. One wait is 5 minutes with most models, and 10 with Gemini and DeepSeek. When an answer has begun and then stops, it is 15.

  - After calls side by side that nobody answers, the plugin asks once more with a single call, since the model can still be loading. If that one waits in vain too, the model is not asked again in the same pass.
  - The next summarizer in the list then gets its turn. Without one, OpenCode compacts by itself.
  - If the model has answered other parts, only the missing one is asked once more.
  - Quick refusals, such as a rate limit, are tried again as before.

  `/lossless-report` names the reason. Two settings of the provider make the wait shorter: `headerTimeout` until the answer begins, and `chunkTimeout` when it stops in the middle.

- c311abd: OpenCode: a session is summarized by one pass at a time. OpenCode prepares its compaction early, and the plugin then started a second pass beside its own background pass. Both asked the model about the same part of the conversation, and somebody paid twice. The compaction and `/lossless-pass` now wait for a pass that is running, and then do only what is missing. If the running pass gets nowhere for 30 seconds, they go on by themselves.
- 0da8838: An undo in OpenCode hides fewer messages that nobody took back. When a prompt was sent while a turn was still running, a compaction came between the two, and the prompt was undone, the end of the earlier turn was marked as undone too. So searches and new summaries left it out. The plugin now notes in the session's store what the undo covers, also for the case that OpenCode is restarted before the next prompt.

  - Messages that an earlier version marked this way stay marked. `lcm_grep` with `include_removed` still reads them.
  - It can still happen when a second compaction came before the undo, or when the undo is the first thing after a restart.

## 0.1.9

### Patch Changes

- 25784e6: `/lossless-gc` waits five seconds at most when OpenCode does not answer whether it still has a session. It then keeps the sidecars and says so. When OpenCode refuses to store the mark that gc needs, the server output says so once, with the reason.
- a5d4f87: A search over past sessions reaches the 300 newest ones, instead of 20, and still ends after 1.5 seconds. It asks the index of all of them first. Then it reads the text itself in the newest 20, for a part of a longer word. It reads the text of the others too, for as long as there is time, when the index found nothing but earlier searches for the same words, or when the query is in Chinese, Japanese, Korean, Thai or another script in which the index often misses a word.

  **OpenCode:** the scope `sessions` finds sessions of the same project only, as it does in Pi. Until now it found those of every project. Worktrees and clones of a repository are one project. A session whose project OpenCode cannot tell, such as a deleted one, is left out and counted in the answer. The scope `all_sessions` still searches everything.

  The answer says how many sessions were not searched, and in how many only the index was asked, so "No matches" is not claimed for text that was not read. It also says how to go on.

  For code that uses `lossless-core` directly: `searchSessions` answers `stopped`, `readInFull` and `textStopped` instead of `truncated`, and `listSessions` lists every session unless it gets a `limit`. `walkSessions` and `sessionWalkNotes` are new.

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

## 0.1.8

### Patch Changes

- 9210c11: Old messages are replaced again on Node 22.19, Node 23 and Node 24.0 to 24.6. Since the last releases, Pi paid for summaries there and never used them, and the extension failed with "column index out of range". OpenCode was affected only where its SDK runs on such a Node. The `opencode` program brings its own runtime and was not.

## 0.1.7

### Patch Changes

- 6e13104: On a Mac, `/lossless-backup` in OpenCode and `/lcm backup` in the ready-made Pi program work again instead of failing with "output file already exists". After a full disk, gc no longer takes a store for just used because it only looked into it.

## 0.1.6

### Patch Changes

- e9ff33d: Long sessions get smaller when they should, the `summarizer` option works, and `/lossless-gc` is safe to use again. Update and go on with your sessions. The update deletes no messages.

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

## 0.1.5

### Patch Changes

- 96b55d9: Compact faster. A pass asked for its summaries one after another, so a long session kept sending its full history until the last answer arrived. Up to four now run at once, both the first-level summaries and the groups that condense them. In a simulation with latencies taken from real OpenCode sessions, a pass of 19 first-level summaries went from about 17 minutes to about 7, with the same number of calls and the same tree.

  The token budgets still apply: a call that might not fit next to the ones in flight waits for their real cost instead of being refused. If the calls in flight cost more than estimated, the pass budget can be overshot by up to four calls instead of one. If a call fails while others are running, with a rate limit, a timeout, an unavailable provider or an error the summarizer cannot name, it is asked again alone before any fallback model is tried, and the rest of that pass runs one call at a time. That pass records one `summarizer-serialized` metric row, and the report counts them by cause. When a provider is down, a pass can try up to four more summaries than before until it gives up.

  Fix a pass that never ended. When two live passes condensed the same summaries, the second one repeated its group forever, because the first one's row stays hidden until it commits. It now stops, uses what it has, and records `condensation-stalled` with the reason `claimed`. No config key or migration changes.

- 53f3405: Estimate the compacted request when OpenCode has no token count. When the newest answer carried no usage record, the plugin estimated the full stored history even though it was sending a summary and the recent messages, so a compacted session could read as full and try to compact again. It now estimates what it sends, including a checkpoint it wrote earlier. A checkpoint also stays in use on the turn the model or its window changes, where it was dropped for one request.

## 0.1.4

### Patch Changes

- 203c1ab: Refresh the build toolchain and the inlined schema library. The OpenCode bundle now carries Typebox 1.4.12, and both packages are built with Vite+ 1.12.0. The suite runs against Pi 1.12.0, and the OpenCode adapter's host types are checked against 2.6.7. No config key, migration or metric row changes.

## 0.1.3

### Patch Changes

- 9c0fdc5: Harden `lossless-gc` against deleting sidecars that are live in another process. Sweeps skip stores active within the last 60 minutes and name them. Bare `--older-than 0` without `--session` is refused. `--session` on a store active within 60 minutes needs `--force`. Candidates younger than 24 hours carry a warning.
- 470a7b7: Verify file bytes and sha256 against the linked message text before inserting file rows on import. A repeated entry id with different text, or a file row whose text differs from the stored message, also refuses the import without writing. Existing rows stay untouched.
- 470a7b7: Add a mechanical tier for noisy tools. Name tools in `mechanicalTools` in summarizer-config, `/lcm` config, or the OpenCode plugin options. Their spans compact into deterministic `mechanical` leaves with zero summarizer spend at compaction time. Every message stays stored verbatim and covered, so the integrity coverage check passes, and heal re-derives a skipped leaf from provenance on demand. There is no ingest filtering.
- 9c0fdc5: Change the default `sidecarDir` to the auto-detected global path. The plugin uses `XDG_DATA_HOME` with a `~/.local/share` fallback, uses `LOCALAPPDATA` with an `APPDATA` fallback and then a `<home>/AppData/Local` fallback on Windows, and uses `./.lossless` when no home resolves. To keep per-project storage, set `"sidecarDir": "./.lossless"`. After upgrading a project that used `./.lossless`, keep that setting to keep its history: `/lossless-migrate` upgrades in place in the configured directory only (dry run by default) and moves nothing, so it cannot recover history left in `./.lossless`. To carry history across, export per session under the old config and import into an empty store under the new one, or stop the server first and copy the `.sqlite`, `-wal`, and `-shm` files across and then migrate. The plugin never moves sidecars.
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
- 6748df1: Add the OpenCode v2 adapter. It mirrors prompts, assistant text, and tool traffic verbatim into a per-session SQLite sidecar; registers `lcm_grep`, `lcm_describe`, `lcm_expand`, and the `/lossless-status`, `/lossless-report`, `/lossless-pass`, `/lossless-backup`, `/lossless-export`, `/lossless-import`, `/lossless-diagnose`, `/lossless-migrate`, `/lossless-gc`, and `/lossless-heal` commands; and records the host's compaction boundaries and summaries beside the rows they replace. `assembly` defaults to true: it builds the leaf and condensed DAG, projects the aged frontier into `session.context`, and hands the same frontier to the host as its compaction checkpoint, marked so the next request re-applies it. `assembly: false` leaves compaction to the host and omits `/lossless-pass` and `lcm_expand_query`. `lcm_expand_query` runs a child session narrowed to the three recall tools, reads the parent's sidecar, returns findings only, and removes the child with its transcript sidecar. Every seam writes a diagnostic row to `metrics.jsonl` (projection, checkpoint, pass, recall, reader), and `/lossless-report` summarizes this session's rows. `lcm_grep` gains `scope` and `lcm_expand` gains `session`, which read other sessions' sidecars read-only; OpenCode keeps one global sidecar directory, so `sessions` and `all_sessions` are equivalent and the reader remains session-scoped. `/lossless-diagnose` builds a redacted bundle and can repair the full-text index. `/lossless-gc` is age-based because the plugin API cannot list host sessions; it exports each transcript before deleting and never touches the current or open sidecar. There is no cockpit in V2 scope: the host TUI extension point exists, so a separate TUI plugin could reuse the same command core later. The adapter has no runtime dependencies, and sidecar files and their WAL are owner-only (0600) with a 0700 directory.
