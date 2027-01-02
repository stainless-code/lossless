# lossless-core

## 0.3.8

### Patch Changes

- 5fcb379: **A fork in Pi begins with the summaries of the session that it was copied from.**

  Until now, `/fork`, `/clone` and `pi --fork` began with an empty store. So a fork of a long session sent
  the whole history with every request, until it had paid for the same summaries again. Now it takes over
  each summary whose messages are all in the fork. A fork of everything then goes on where the original
  session was, so the provider's cache can go on too. The original session is only read.

- 27b37de: The READMEs and the agent skills say the same as the new documentation, and link to it. Their examples and outputs are the tested ones from there. How the engine works inside, which the README of `pi-lossless` described, is in `docs/engine.md` of the repository.

## 0.3.7

### Patch Changes

- 46f2de9: The size of a store counts the log beside it. `/lcm doctor` said "4 KB" for an open store of 724 KB.

## 0.3.6

### Patch Changes

- b50a9a6: The packages name the code of others that they contain, with its license, in `THIRD-PARTY-NOTICES.txt`:
  typebox in `opencode-lossless`, and Pi's patterns for overflow errors in `lossless-core` and `pi-lossless`.
  Both are under the MIT license, which asks for that.

## 0.3.5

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

- f3fe7d2: `SidecarStores` can close the sidecar of one session and keep the others open: `release(sessionId)`.
  A host can choose how a session id becomes a file name (`stemOf`), and how long a write waits for
  another process (`busyTimeoutMs`).
  A store without summaries can take over those of another one that holds the same messages, under
  their ids (`adoptSummaries`, `reserveSummaryIds`). How a pass runs is part of the core now
  (`runPass`).

  `retrievalText` gives the text that an agent reads of a retrieval run.

  A pass can refuse to put cut text in the place of a summary (`refuseCuts`). It keeps the
  summaries that are whole, also after an abort, and fails with `PassIncomplete`.

## 0.3.4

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

- 8187686: **A compaction in Pi no longer summarizes the text of the one before.** Pi stores that text as an
  entry of the session, and the summarizer got it as if somebody had said it, up to twice
  `summaryTokens` each time. Now it reads only what was said. Over 30 compactions with the real Pi and
  a stand-in model that saved 3 of 109 requests, so it is mostly a little less input, and no content
  that is told twice. It also keeps out what was left behind with `/tree`: until now, the text of a
  compaction on the abandoned branch brought those messages back into a later summary (#113).

## 0.3.3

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

## 0.3.2

### Patch Changes

- f0f5eae: New `ingestHistory` stores a history of any length in parts of 500 messages. Each part is one
  write to the disk. `ingestEntries` still leaves the transaction to its caller.

  `IngestStats` has a new field `unlinked`: messages that `ingestHistory` stored without the link
  to their file, because that part of the store is damaged. A locked store and a full disk are
  passing faults, so there the message waits for the next call. An error of a full disk now says
  so, instead of "cannot rollback - no transaction is active".

## 0.3.1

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

## 0.3.0

### Minor Changes

- a5d4f87: A search over past sessions reaches the 300 newest ones, instead of 20, and still ends after 1.5 seconds. It asks the index of all of them first. Then it reads the text itself in the newest 20, for a part of a longer word. It reads the text of the others too, for as long as there is time, when the index found nothing but earlier searches for the same words, or when the query is in Chinese, Japanese, Korean, Thai or another script in which the index often misses a word.

  **OpenCode:** the scope `sessions` finds sessions of the same project only, as it does in Pi. Until now it found those of every project. Worktrees and clones of a repository are one project. A session whose project OpenCode cannot tell, such as a deleted one, is left out and counted in the answer. The scope `all_sessions` still searches everything.

  The answer says how many sessions were not searched, and in how many only the index was asked, so "No matches" is not claimed for text that was not read. It also says how to go on.

  For code that uses `lossless-core` directly: `searchSessions` answers `stopped`, `readInFull` and `textStopped` instead of `truncated`, and `listSessions` lists every session unless it gets a `limit`. `walkSessions` and `sessionWalkNotes` are new.

### Patch Changes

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

## 0.2.2

### Patch Changes

- 9210c11: Old messages are replaced again on Node 22.19, Node 23 and Node 24.0 to 24.6. Since the last releases, Pi paid for summaries there and never used them, and the extension failed with "column index out of range". OpenCode was affected only where its SDK runs on such a Node. The `opencode` program brings its own runtime and was not.

## 0.2.1

### Patch Changes

- 6e13104: On a Mac, `/lossless-backup` in OpenCode and `/lcm backup` in the ready-made Pi program work again instead of failing with "output file already exists". After a full disk, gc no longer takes a store for just used because it only looked into it.

## 0.2.0

### Minor Changes

- e9ff33d: Everything that is new in Pi and OpenCode, in detail. The changelogs of `pi-lossless` and `opencode-lossless` have the short version.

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

## 0.1.6

### Patch Changes

- 96b55d9: Compact faster. A pass asked for its summaries one after another, so a long session kept sending its full history until the last answer arrived. Up to four now run at once, both the first-level summaries and the groups that condense them. In a simulation with latencies taken from real OpenCode sessions, a pass of 19 first-level summaries went from about 17 minutes to about 7, with the same number of calls and the same tree.

  The token budgets still apply: a call that might not fit next to the ones in flight waits for their real cost instead of being refused. If the calls in flight cost more than estimated, the pass budget can be overshot by up to four calls instead of one. If a call fails while others are running, with a rate limit, a timeout, an unavailable provider or an error the summarizer cannot name, it is asked again alone before any fallback model is tried, and the rest of that pass runs one call at a time. That pass records one `summarizer-serialized` metric row, and the report counts them by cause. When a provider is down, a pass can try up to four more summaries than before until it gives up.

  Fix a pass that never ended. When two live passes condensed the same summaries, the second one repeated its group forever, because the first one's row stays hidden until it commits. It now stops, uses what it has, and records `condensation-stalled` with the reason `claimed`. No config key or migration changes.

## 0.1.5

### Patch Changes

- 2516b70: Read occupancy from the context Pi sends after a compaction. The stale-report guard compared Pi's token count, which measures the compacted projection, with an estimate of the full history it replaced. Past a certain size the guard took the real count for a leftover from another process and used the estimate, so a compacted session could report more than 100% on every turn, rebuild its projection each time, and start summarizer passes early. One observed session reported 122% while the provider measured 11%. The estimate now covers the projection while the pin still matches the messages, the model and the window. When a pin is dropped or cleared, the turn that returns to the full history uses the estimate instead of the projection's smaller count, so a switch to a smaller window no longer reads as nearly empty, and neither count is sampled for calibration. No config key, migration or metric schema changes.

## 0.1.4

### Patch Changes

- e4d21ef: Load on Bun without a transpiling loader. The diagnose bundle's host version lookup imported `findPackageJSON` from `node:module`, which Bun does not export, so importing `lossless-core` on Bun, or compiling `pi-lossless` into a Bun executable, failed with a `SyntaxError` before any code ran. The lookup now walks `node_modules` itself. Pi's own extension loader hid the gap, so a normal Pi install was not affected. Bun 1.4.0 is the oldest version that works, because the store needs `node:sqlite`. No config key, migration or metric row changes.
- 203c1ab: Refresh the build toolchain and the inlined schema library. The OpenCode bundle now carries Typebox 1.4.12, and both packages are built with Vite+ 1.12.0. The suite runs against Pi 1.12.0, and the OpenCode adapter's host types are checked against 2.6.7. No config key, migration or metric row changes.

## 0.1.3

### Patch Changes

- 470a7b7: Verify file bytes and sha256 against the linked message text before inserting file rows on import. A repeated entry id with different text, or a file row whose text differs from the stored message, also refuses the import without writing. Existing rows stay untouched.
- 470a7b7: Signal a watermark miss on the ingest path. A full rescan now writes one `ingest-rescan` metric row and, in interactive sessions, one UI warning. Empty entries stay silent and ingest behavior is unchanged.
- 470a7b7: Add a mechanical tier for noisy tools. Name tools in `mechanicalTools` in summarizer-config, `/lcm` config, or the OpenCode plugin options. Their spans compact into deterministic `mechanical` leaves with zero summarizer spend at compaction time. Every message stays stored verbatim and covered, so the integrity coverage check passes, and heal re-derives a skipped leaf from provenance on demand. There is no ingest filtering.
- 470a7b7: Report orphan sidecars in doctor. `integritySnapshot` now lists sidecar files and stale `wal` and `shm` files with no live session (`.sqlite` by default, `.db` for Pi). `checkIntegrity` reports them as a read-only `orphan-sidecar` finding through `lcm doctor` and the diagnose bundle. Report only. Deletion stays manual.
- 470a7b7: Upgrade recall search. `lcm_grep` takes `role`, `date_start`/`date_end`, and `tool_name` filters. Role and time are SQL predicates on the stored columns with a covering index. Tool scope is an FTS rewrite against `[tool:Name]` markers with no new table or index. `lcm_expand` takes an `anchor` entry id that centers the listing window with edge clamping. The recall manifest and the retrieval brief order by stop-word stripped query-word overlap over summary headers. A read-only files view lists each linked file once with an incomplete-coverage flag and a `large-inline` mark. No migration and no new writer.
- 0c70748: Ask providers for a whole number of tokens. A leaf target was half of the calibrated chunk budget, so it was fractional whenever that budget was odd, and a provider that validates `max_tokens` as an unsigned integer rejected the call with a 422. The ladder then stored the deterministic truncate: in one week of Pi sessions that was 1,315 of 5,358 summaries, with 540 rejected calls naming values such as `max_tokens: 5543.5`. The request builder now rounds to nearest, never below one, and treats a non-finite budget as that floor, before the reasoning headroom is added. Integer budgets produce the same request as before. No config key, migration or metric row changes.

## 0.1.2

### Patch Changes

- de419eb: Ship a versioned Intent skill with each package (`skills/<name>/SKILL.md` in the published tarball): install, command and recall vocabulary, config essentials, and common mistakes, stamped with the package version on release. Adds `skills` to each package's published files and validates skills on publish and in CI.

## 0.1.1

### Patch Changes

- 6748df1: Add the three host seams the OpenCode adapter uses: `renderableFrontier` renders a store's DAG frontier for a host checkpoint, `grepView` accepts an `expandTool` name so each adapter can name its own expansion tool, and `LcmStore.entryCountWithPrefix` counts a family of rows without a table scan.
- 6748df1: Refresh every external dependency to its newest published version: Vite+ 1.4.0 and Vitest 5.0.5, TypeScript 7.0.2, `@types/node` 26.6.5, `@changesets/cli` 3.0.3, Pi 1.4.0, OpenCode 2.1.4, Typebox 1.4.3, Blume 2.2.5, and Bun 1.4.4. Pi host packages now use the `*` peer range its package guide documents for packages the host supplies.
- 6748df1: Derive the heal source window from the summary target instead of clipping every source message at a fixed 3,000 tokens. The window is clamped to the summarizer request budget and has an explicit `healSourceTokens` override in Pi and OpenCode. A leaf that exceeds one window is mapped through up to eight exact windows and reduced once, so a large tool result can become clean without one enormous prompt. A source beyond the bounded plan is blocked without another model call, while a mechanical node gets one improvement. Heal reports now separate clean repairs from improvements and record source-blocked nodes.
- 6748df1: Add per-node summary timing, session-correlated engine rows, and adapter-routed metrics. OpenCode now writes engine and summarizer rows to its sidecar log, exposes the summarizer call and pass budgets, marks character-derived usage as estimated, and reports summary latency, cap outcomes, and abandoned rows. Add persistent summary quality: clean, clipped, mechanical, and derived. Existing stores migrate to generation 2, and a failed parent stays visible as derived. Add a bounded heal command in both adapters. It finds tainted summaries and their ancestors, re-derives them from stored source bottom-up, rejects another mechanical result, and supports a dry run. A heal owns its store connection so a plugin reload cannot finalize it, and one session allows one heal at a time. Mechanical work runs before a clipped retry, so a bounded run keeps making progress.
- 6748df1: Create store files owner-only before SQLite opens them, so the database, WAL, and shared-memory files are 0600 from the first write, and repair an existing world-readable database on open.

## 0.1.0

First release.
