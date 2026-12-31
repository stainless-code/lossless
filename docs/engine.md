# How the engine works inside

For somebody who works on Lossless: which part of [the paper](https://papers.voltropy.com/LCM) each mechanism comes from, which limits it has, and why. The text stood in the README of `pi-lossless` before. Users read [how it works](https://stainless-code.com/lossless/concepts/how-it-works) instead.

## Mechanisms

- **Passive logging** (always): every turn ingests messages idempotently into
  SQLite+FTS5, zero-cost continuity below the swap point.
- **Async regime**: past the swap point, the `context` hook swaps the aged
  head for a summary pointer between turns. Swaps are commit-batched, the
  projection stays byte-identical (pure appends, provider-cache-safe) until
  the recut line, then one monotonic re-cut. Each turn makes a little more of
  the session old, so summaries usually end a little before the old part does.
  They replace exactly the messages they cover, and what became old since stays
  as it is until the next cut. Ready summaries wait for one more pass only when
  they cover less than half of what is old and not yet replaced. Three passes
  that lead to no replacement pause the next one for ten minutes.
- **Blocking regime**: at Pi's own compaction limit, LCM replaces default
  compaction with escalated DAG summaries. It never cancels, and on failure it
  falls back to the Pi default. That text of Pi stays in front, whole, until later
  compactions have made the missing summaries. The same goes for messages from before
  the install. That costs requests: a session of 300 messages took 111 over its first
  four compactions, about 300,000 tokens of input, and 5 or 6 for each one after that.
- **OpenCode's compaction**: the adapter hands the host the frontier as the
  checkpoint, made new each time. When a summarizer gives no answer, OpenCode writes
  its own summary, which stays in front until the adapter has summaries of the same
  messages, and for good when it cannot be sure of that. A session that the provider
  compacts itself is left alone, because there is no text to go on from.
- **Long messages**: a summarizer gets 12,000 characters of a message by default: the
  first ones, or of a tool result the first 8,000 and the last 4,000. The summary names
  what is missing and the `lcm_expand_query` call that reads it. A repair reads long
  messages whole, up to eight windows for one summary (`healSourceTokens`). A summary
  with more than that keeps the line.
- **Recursive DAG** (paper §2.1): each compaction summarizes only the
  messages no leaf covers yet, then condenses the frontier one depth at a
  time. A group is a run of adjacent nodes that share a depth: the oldest such
  run at the shallowest depth that has one, at most `MAX_DAG_FANOUT` (8)
  children, repeated while the pointer block is over the summary budget.
  Up to four summaries run at once, and the tree is the one a serial pass would
  build. A call that meets a rate limit, a timeout, an unavailable provider or
  an unrecognized error while others are running is asked again alone, and the
  rest of that pass runs one call at a time and records `summarizer-serialized`.
  A host that gave up waiting says `unanswered`. That model is asked once more
  alone, and after a second wait in vain not again in the pass, unless it has
  answered other parts. In OpenCode a pass also waits for another live one of the
  session, until that one has stored nothing for 30 seconds.
  Nothing is summarized twice; every node expands back to its verbatim
  messages through provenance. The projection carries every frontier id: when
  the text does not fit twice the budget it is stubbed (header, a 200-character
  slice, and a note naming `lcm_describe`) rather than dropped, and a frontier
  that is still over budget is reported instead of resolved by eviction. The
  depth cap of 8 is a structural assert, not a policy, and with 8 children per
  node it covers 8^8 leaf chunks; a pass that cannot meet its budget records
  `condensation-stalled`. The engine writes `[lcm:summary #id depth d span
  a..b]` next to every summary the model sees (paper §2.4).
- **Three-level escalation** (paper Fig. 3): preserve-details → bullets →
  deterministic truncate of the source text, accepted only on strict token
  reduction. Level 3 is stored like any other level (tagged
  `[lcm:truncated]`), which is what guarantees convergence. No compaction uses
  it (`refuseCuts`): when no model answers for a part, the host writes the summary. Level 2 keeps
  level 1's output budget instead of a fraction of it, because a smaller cap
  makes a reasoning model likelier to answer nothing, and level 3 already
  covers the floor. A node whose text lands over twice its target earns one
  level-2 make-smaller pass; the smaller text becomes the primary one and the
  thorough text is kept as the node's rich tier.
- **Recall is one delegation, not a context flood**: `lcm_grep` and
  `lcm_describe` run in the main loop, and reading originals goes through
  `lcm_expand_query`, whose reader expands them in its own context and returns
  findings. The reader reads at most `max_tokens` (default 10,000) over at most
  6 turns, and it pages inside a single message, so nothing stored is out of
  reach. Paper Appendix C restricts raw expansion to a sub-agent; Pi has no
  `Task` tool, so the reader is an in-process loop with its own context
  and no write access to the store.
- **Raw blocks**: the derived text is what the index and the summarizer read,
  and it is not always the whole message. A thinking block, an image, a
  signature, or a block type the renderer does not know is kept as a payload on
  the row, and a read returns it. A message whose derived text is complete
  carries no payload, so the common case stays one copy. Payload size is
  reported by `/lcm doctor`; a row written before this build keeps only the
  derived text, and deleting the store and restarting rebuilds it from the
  session file.
- **Tiered summaries**: when the ladder picks its terse rung over a thorough
  one, the node keeps the thorough text as a second tier. The projection serves
  the richest tier that fits its budget, so a frontier under pressure drops a
  node to its shorter text before it drops to a 200-character stub, and the
  pointer survives every rung. `lcm_describe` returns the thorough text and
  names both sizes.
- **File handles (paper §2.2)**: a tool result above `largeFileChars` whose call
  named a path becomes a file. The store keeps a descriptor (path, content id,
  the kind the body turned out to be, an exploration summary, and a bounded head
  of the body) beside the verbatim text, the summarizer reads that descriptor
  instead of a clipped body, and the handle propagates up the DAG, so
  `lcm_describe` on a condensed node lists the files its children cover, each
  with the first line of its summary. The exploration summary is built by rule,
  with no model call and no parser: code names its top-level declarations
  (`TypeScript, 240 lines; 18 top-level declaration(s): function compact, class
  Engine, ...`), JSON names its shape and one level of nesting (`array of 412
  objects, keys: id, name`), JSONL names its row keys, a table names its columns,
  Markdown names its headings, and text names its size and first line. A family
  with no rule reports its size rather than guessing, names are capped at 12 with
  `(+N more)`, and the whole summary line stays under a line of the preview. A body that large with no path is
  stored as ordinary text and recorded as `large-inline`, so "no files here" is
  told apart from a trigger that missed.
- **Procedural long-context evaluation (paper §4, §5)**: generated context of
  any length with a known answer. A seeded generator writes turns with needles
  (`N07=4821`) spread through them, the harness drives this build's own
  compaction passes over the result, and then asks two questions: is every needle
  still returned verbatim by address, covered by the DAG, and readable in one
  bounded reader window, and can a question that needs all of them still be
  answered from the surface a model sees without recall, with the recall path
  counted separately and a failure count that has to stay zero. One small seed
  runs in CI; longer ladders run on demand with `bun run eval` from a checkout of
  the repository, which prints one row per length and appends an `eval` metrics
  row per run.
- **Removed branches**: Pi's session tree can move the leaf, which takes entries
  out of context without deleting them. Those entries are marked and their
  bytes are kept: `lcm_grep` skips them unless `include_removed` is set, an
  included hit is labelled `[removed]`, and an addressed read returns the text
  with a marker. Navigating back clears the mark, so an abandoned branch
  becomes visible again.
- **Integrity**: `/lcm doctor` runs checks over the store (full-text
  index, summary spans, node shape, children that a committed node names,
  duplicate spans, foreign keys, recorded schema version, runs whose writer is
  gone, and how many messages have no leaf yet) and names a bounded sample of
  offending ids. `--repair` rebuilds the index, drops summaries whose span names
  an entry the store does not hold or whose child is gone, removes duplicate span
  rows, keeping the row that can still be expanded, and reaps the rows a run
  whose writer died left behind. A run this process wrote is left alone, and a
  row whose pid an unrelated process now holds reads as live, so it waits for
  that process to exit.
- **Telemetry**: `~/.pi/agent/lcm/metrics.jsonl` logs every context decision,
  per-message provider usage (fresh vs cached, cost), one row per summarizer
  call with the model, stage, and what the provider billed, one row per recall
  call, a heal-start row, one heal-node per attempted node, a heal-complete row,
  one per externalized file, and one per branch change.
  `/lcm doctor` reports the thresholds, the zone, and the summarizer chain that
  are in effect, which answers what the log recorded after the fact.
- **Verbatim storage**: message text is stored whole, whatever its size.
  `lcm_grep` with `query` first matches the first 100,000 characters of a message,
  because that is what the token index holds, and then reads the whole text for up
  to one second; with `pattern` it reads every character, up to 200,000 per message
  and one second per call. A hit reports
  the matching text with whitespace collapsed and the line clipped at 400
  characters, and names the entry id that `lcm_expand_query` reads in full;
  `/lcm export` writes every character. The bounds stay separate and each is
  named in the output that hits it: the index reaches 100,000 characters, a
  pattern reads 200,000 per message and stops at one second, one grep line is 400
  characters, one reader window is 20,000 characters, and one call reads at most
  `max_tokens`.

## What the store and the masking promise

- Stores are plaintext SQLite files under `~/.pi/agent/lcm/`, chmod 0600. A
  store is the only copy of what the session produced, so it holds the secrets
  the session contained, verbatim and unrewritten.
- Redaction is best-effort pattern matching, not a hard security boundary. It
  runs on the way out, at every seam that hands stored text to a model, and it
  never touches a stored row. Provider key shapes, private keys, tokens in
  `Authorization` headers and passwords in addresses (`scheme://name:password@host`)
  are matched exactly. An assignment is rewritten when its value carries a digit,
  or when it is written the way an env file writes it (`KEY=value`, no space
  before the `=`).
- These pass through: a secret of letters only in code (`password = "correcthorse"`),
  a bare one broken up by punctuation such as a dot, a password in an address that
  holds a slash, a quote or a space, a key without a known shape or a telling name
  next to it, a key split over two messages, the end of a private key without its
  first line, and anything encoded again, for example a key inside base64.
- What a search finds, its order and its count come from the text outside a mask. So
  they do not tell whether a guess at a secret is right. How long a search takes can
  still differ in very large stores. Masking is not a lock either: the store on disk
  holds the text as it was, for any tool that can read files.
- `NEAR` in a query leaves out messages with a masked secret.
- The live messages of the session are not masked. The agent works with them, and
  the model saw them when they were new.
- `redactSecrets: false` disables masking on every outbound seam. It changes
  nothing on disk, because storage never consults it. A row that a read masks is
  still in the store, and a later read with the toggle off returns it.
- The session file is the source of truth: delete the store DB under
  `~/.pi/agent/lcm/` and restart to rebuild the index.
- `/lcm export`, `/lcm backup` and gc transcripts are store surfaces, so they
  carry the stored bytes, secrets included. They are your own data and deserve
  the same care as the original session file. An export carries committed
  memory, so a pass that is still running is not in it, and an import is refused
  until that pass finishes.
- Cross-session search reads files outside this session: line 1 of every session
  file in the sessions root (its `cwd`, id and timestamp, never a message), and
  the stores of the sessions that match the scope, opened read-only with writes
  forbidden on the connection. Findings pass the same redaction as in-session
  recall, and nothing from a past session is injected or stored into this one.
  `/lcm migrate` is the only path that writes to a past session's store, and it
  is explicit and dry-run by default.
