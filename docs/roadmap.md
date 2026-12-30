# Roadmap

Forward-looking work only. What the current release does is in the
[README](../README.md) and on the
[docs site](https://stainless-code.com/lossless/); behavior lives in the code,
and the comparison with other packages, with their versions and the day, is in
[`compare.mdx`](../apps/docs/content/compare.mdx). Users read
[a shorter list](https://stainless-code.com/lossless/roadmap), which
[`parts.ts`](../apps/docs/pages/_roadmap/parts.ts) holds. Each item below names the evidence
that would close it and what it costs. Nothing here is built before it has a
measurement or a defect behind it.

## Paper conformance

The mechanisms are in [how the engine works inside](engine.md).
Where this implementation departs from the paper, and what it does not claim:

**Accepted deviations**

- **Level 2 keeps level 1's output budget** rather than a fraction of it. A
  smaller cap makes a reasoning model likelier to answer nothing, and level 3
  already covers the floor.
- **Raw expansion is delegated** instead of running in the main loop. The paper
  restricts its expand tool to a sub-agent it spawns; Pi core has no task tool,
  so `lcm_expand_query` runs an in-process reader with its own context, a token
  budget (default 10,000), a turn cap (6), and read-only store access. It
  returns findings, and a windowed read pages inside a single message, so no
  stored character is unreachable.
- **A lone over-budget node is reduced in place.** The paper replaces a block in
  the active context with a pointer to a newly stored summary, so the DAG grows;
  this build re-summarizes the node's own text on the terse rung, keeps its id,
  kind and depth, and stores the answer only if it is much smaller. The paper's
  taxonomy names a leaf as a summary of a span of messages and a condensed node
  as a summary of several summaries, so this node is a second-generation summary
  of itself that the paper does not name. The invariant holds: the node keeps
  every pointer to its children, which keeps the originals reachable.
- **The depth cap (8) is a structural assert, not a tuning policy.** With fanout
  8 it covers 8^8 leaf chunks, and a pass that cannot meet its budget records
  `condensation-stalled` instead of stopping silently.
- **A node keeps a second, richer tier of its own text.** The paper stores one
  text per node; this build stores the thorough rung beside a terse one and
  serves the richest that fits the projection's budget. One id, one span, every
  child pointer, so the originals stay reachable.
- **Large-body externalization keeps the bytes and adds a handle.** A tool
  result above `largeFileChars` whose call named a path keeps its verbatim text,
  and a descriptor (path, content id, the kind the body turned out to be, an
  exploration summary, and a bounded head of the body) is stored beside it. Two
  deliberate differences: externalized does not mean the bytes left the message
  row, because storage is already verbatim and a second blob store would add a
  thing that can go missing without removing anything; and the trigger is a path
  named by the tool call, because a size heuristic mislabels a large paste as a
  file and invents a path the message does not carry.
- **A descriptor's summary is extracted by rule**, never by a model or a parser,
  because the descriptor has to be built at ingest, where a provider call would
  be a cost on every large tool result. Code names its top-level declarations
  per family, JSON its shape plus one level of nesting, JSONL its row keys, a
  table its columns, Markdown its headings, and text its size and first line.

**Conformance gaps**

- `llm_map`, `agentic_map`, and scope-reduction delegation are not implemented.
  Paper §4.3 attributes its OOLONG advantage chiefly to LLM-Map, so those
  numbers are not claimed here and no campaign reproduces them.

## Open work

**Being made: old tool output makes room without a model**
([#57](https://github.com/stainless-code/lossless/issues/57)). Messages and answers
are still summarized by one. It becomes the default only if
[a test with a real model](https://github.com/stainless-code/lossless/issues/56) shows
that an agent finds its way as well as with summaries. Item 3 is the wider question
behind both.

1. **The long-context evaluation is the evidence generator, and it measures
   retrieval, not summary quality.** Its summarizer is mechanical by design, so
   a paraphrase-based needle (rather than a key-value line) is a different
   generator. This is the first item to build, because it is the only source of
   measured evidence for the rest of this list.
2. **Search more than the 20 newest sessions**
   ([#55](https://github.com/stainless-code/lossless/issues/55)). It needs no
   index. Measured on an idle Mac mini with stores of 600 messages and 3.1 MB each:
   100 sessions take 0.1 to 0.3 seconds, 300 take 0.3 to 0.5. So only the number goes
   up, and the deadline of 1.5 seconds stays what bounds a search. A search with
   nothing in the disk cache is still to be measured.
3. **C2: deterministic briefs against LLM summaries.** No published peer
   benchmark establishes that runtime-written deterministic briefs match LLM DAG
   summaries (the one that exists has 1 to 4 runs per condition, author-built and
   author-scored; see [`compare.mdx`](../apps/docs/content/compare.mdx)). Protocol:
   corpora are our own long session transcripts; arms are the host default, this
   build's LLM DAG, this build's deterministic briefs, and the
   deterministic-folding peer; metrics are recall accuracy on withheld
   early-session questions, fresh against cached input tokens, wall clock, and
   summarizer spend; the bar is to replace LLM summaries only if recall is
   indistinguishable across multiple sessions and cost is meaningfully lower.
4. **C3: overflow rollback.** A cleaner overflow recovery than falling back to
   the host's default compaction: branch the session leaf back to the last
   transmissible message, compact, then retry. Adopt only if overflow frequency
   matters, and note that the rollback rewrites the window, so it belongs at a
   commit boundary.
5. **Token estimation.** A model that reports no usage keeps the constant ratio,
   and a model switch mid-session keeps the previous session's ratio until the
   store reopens.
6. **The believed window.** A corrected window still reads whatever
   `ctx.getContextUsage()` reports, so the open question is whether the host
   should report a figure it has not measured. Separating a resume from a model
   switch as the trigger still needs a reproduction; the guard covers both
   because it reads the context rather than the triggers.
7. **Summarizer spend.** Both caps rest on one session's measurements, and a
   per-turn cap is a different decision from a per-pass one. A provider that
   alternates failure and success is never capped by the per-pass failure
   counter, because a usable answer resets it, and a span remembered for a
   minute is probed again after it. OpenCode now exposes both caps and records
   summary latency and cap outcomes; a stored `[lcm:truncated]` node can be
   repaired on demand with `/lossless-heal` or `/lcm heal`. Still open: an
   automatic async continuation after a cap that leaves the uncovered tail for
   the next pass, and the long-context measurement that would justify a
   per-turn cap. The repair path must not auto-raise a budget from metrics.
   The heal source window is derived from `summaryTokens` at 8x, clamped to
   3,000 through 24,000 and to the request budget, with `healSourceTokens` as
   the explicit override. A leaf that fits one window is sent once; a larger
   leaf is mapped through up to eight exact windows and reduced once, so the
   observed 706k-character sources can become clean without a single enormous
   prompt. A source beyond the bounded plan is blocked without a call; a
   mechanical node gets one improvement. The next evidence gate is whether
   eight windows remain enough after the next real compaction, or whether the
   window count itself needs a setting.
8. **The stub floor.** A 20-node frontier costs about 1,650 tokens at any budget,
   because a stub is about 79 tokens (a 200-character preview, the elision
   marker, and the header). Condensing further or a cheaper stub both move a
   paper property rather than a number.
9. **A claimed range.** A range another live run claimed is still paid for
   before the claim is known.
10. **A third consumer: DeepSeek.** OpenCode v2 shipped on its own adapter
    (`packages/opencode`); the live gate and the two host limits (a child-session
    reader, estimated summarizer usage) are in
    [the tools](../apps/docs/content/reference/tools.mdx) and
    [the settings](../apps/docs/content/reference/opencode-settings.mdx).
    The adapter for the DeepSeek harness is in `packages/deepseek`. It had one run with a real
    model. Open are a comparison in which the harness alone compacts too, how good the
    summaries are, and macOS and Windows. [The comparison](../apps/docs/content/compare.mdx)
    covers Pi and OpenCode on one audited page.
    **Claude Code and Codex**, read on 30 December 2026. The hooks of
    [Codex](https://learn.chatgpt.com/docs/hooks) can add context and stop a
    compaction, and can't replace older messages or give the summary. The
    [hooks of Claude Code](https://code.claude.com/docs/en/hooks) can't either, but
    its mods can: the event `session.compact` in
    [their types](https://github.com/anthropics/claude-code/blob/main/mods/types/claude-code.d.ts)
    takes messages of a plugin as its answer, and `$.session.compact()` starts one
    between turns. Before each request (`turn.step`), the messages stay the engine's.
    So an adapter could work at compactions. Nobody has tried it.
11. **The gallery asset.** A `video` (mp4, hover-autoplay) or
    `image` field per the Pi packages documentation: a long session, context
    filling, the swap notification, then `lcm_expand_query` recovering verbatim
    content. Highest-leverage item for adoption, zero functional ROI.
12. **An OpenCode cockpit (deferred, wont-fix for V2).** The host exposes a
    TUI extension point with slot mounts (including `session.panel`), so the
    earlier no-surface gate is stale; the lifecycle commands still cover
    backup, export, import, diagnose, migrate, and gc, but not the editable
    settings panel Pi has. The Pi-only surface that stays out of V2 is listed
    in [the comparison](../apps/docs/content/compare.mdx).
    A separate TUI plugin could reuse the same command core. Evidence gate: a
    live session changes one option through a TUI and persists it without a restart.
13. **A human DAG visualizer plus console (`packages/viz`, opt-in).** A side
    package that reads stores read only and shows the DAG a human can click,
    plus a console that runs the same views the recall tools run. Base shape:
    zero runtime dep CLI with `dump` (one self contained HTML file, inline
    SVG under 2,000 nodes else canvas, vanilla JS filters), `snapshot`
    (machine JSON), `console` (readline REPL over grep, describe, expand,
    files, stats, doctor, export), and `doctor` (text rollup). Scope resolves
    through existing discovery (`listSessions` and `sessionsForScope` for Pi,
    `SidecarStores` and `listSidecarRefs` for OpenCode) with session,
    sessions, all_sessions, path, and dir modes; cross session search reuses
    `searchSessions` caps. Filters compose: role, date range, toolName through
    `toolScopeMessageIds`, FTS query with phrase fallback or regex pattern,
    quality, depth, kind, removed flag. The snapshot envelope is versioned
    (v1, qualified node ids, direct provenance edges only, thorough tier as a
    badge plus token count, budgets with truncated plus cursor). Read only by
    default; heal apply, repair, import, and config set need `--write` or
    `write on`, and the package ships no model client. Safety: readOnly then
    queryOnly opens, stale stores counted as skipped never migrated, redact
    before clip and before embed, basenames only, atomic 0600 writes, size
    guard with exit codes. Later grafts: an optional loopback serve mode for
    live clicking (per request open and close, 403 without write, token only
    behind allow remote), and live updates as polling rather than push. A
    `--watch` flag on `dump` and `snapshot` re-sweeps on a `--poll-interval`
    (default 5 s, floor 1 s) using file stat then a one statement
    committed-only version read per store, and rewrites the output atomically
    only when a version tuple moved; an unchanged sweep performs no write.
    The page and the serve UI share one badge vocabulary (`live`, `as-of`,
    `refreshing`, `behind`, `compacting`, `stale`, `unknown`, `skipped` with
    reason), always paired with an absolute as-of timestamp. Serve mode adds
    `GET /api/versions` (per session version tuples in one round trip) and
    `GET /api/version` (single session with the `hasLiveRun` compaction
    verdict), plus ETag and 304 on the graph family so idle polls cost
    headers only. Polls open read only and close per sweep, never migrate,
    count `StaleStoreError` as skipped, and never claim `live` without a
    version compare inside `--stale-after`. Per session intervals back off
    when idle (the selected session stays pinned at the base rate) and harder
    on error; a sweep that exceeds its deadline marks unprobed sessions
    `unknown`. An optional directory watcher may schedule an early sweep
    (trailing debounce with ceiling, staggered resync, `degraded` flag on
    failure), but only the version tuple asserts change; and a periodic
    fingerprint re-compare closes the counter-only blind spot for in-place
    committed rewrites. Navigation contract (Glance / Explore / Forensics):
    one page, three explicit modes with visible control budgets 6 / 12 / 24,
    counted without the switcher, the read-only badge, or keyboard-only
    affordances. Glance is the first-run default and answers whether
    everything is fine plus what changed, in plain words, with pause and
    skipped-note controls only. Explore holds the graph canvas plus one
    reading pane, filters in a single collapsed disclosure with a count
    badge. Forensics holds scope pills, full tables, console, doctor, events,
    watch interval, and export, grouped so the total stays 24; a twenty-fifth
    control demotes an existing one into the palette or a disclosure.
    Switching is instant, client side, and never automatic; selection, scope,
    session, filters, and zoom persist across modes, last mode restores on
    return, deep links win. Jargon tiers with the mode: plain words in
    Glance, translation beside the term in Explore, full internals plus
    glossary in Forensics. Glance ranks what matters now with reasons
    (frontier, needs attention, biggest change) plus contextual next actions,
    and health reads as a verdict card. Visual contract (sourced, no new
    controls): near-black canvas with 1px borders drawn once, two text levels
    plus a quiet tertiary, 13/14px copy with 12px tabular secondary, 6px radii
    with 9999px reserved for pills, one restrained accent, text-safe status hues
    always paired with words and shape, direct on-node labels, 2px primary edges
    with 30 percent dim isolation, sourced motion tokens only with reduced motion
    honored, 2px focus rings, and four empty states each carrying a primary
    action. Evidence gate: one fixture session
    dumped to HTML with node and edge counts matching store provenance, no
    fixture secret in the file, a two sweep watch run with no writes between
    performing no second write, a first-time user reaching what a summary
    covers in two clicks with no docs, a control count test holding the
    budgets, and the tree green. Deleting `packages/viz` removes the
    feature; core stays untouched.

## Considered and deferred

Each of these was verified in peer source and is worth doing only with a reason.

- **Idempotent ingest as one statement** (`UNIQUE(..., dedup_hash)` plus
  `INSERT ... SELECT MAX(seq)+1 ... ON CONFLICT DO NOTHING`) removes a
  check-then-insert race. Ours already dedups on a unique key; revisit only if a
  live race is observed.
- **Branch sweep as a catch-up** for a dropped ingest hook. Deferred because the
  `turn_end` batch plus the `session_start` backfill already recover the same
  ground, and a sweep is only worth its cost if a real gap is seen.
- **Ancestry-based branch invalidation** (require a node's producer branch head
  and its replacement boundary to still be in the active ancestry). Deferred
  until branch navigation produces a wrong read in real use.
- **Deterministic repair before falling back** (drop the bullets that carry an
  unsupported exact value, then re-validate). Deferred behind the token
  accounting, because a repair loop is only worth having once the accounting it
  feeds is sound.
- **A files-touched manifest injected as engine-computed ground truth**, with an
  incomplete-coverage flag. Deferred: it is the largest item here and it needs
  the long-context evaluation to show it helps.
- **Post-compaction damage detection** (score re-reads of just-compacted paths,
  repeated questions, contradictions). Deferred behind the evaluation for the
  same reason, and because the score has to be definable from stored rows alone.
- **Content-addressed artifact discipline** (temp file, fsync, rename, 0600,
  verify before reuse, refuse the offload when the pointer is larger than the
  body). Deferred because this package keeps the bytes in the row on purpose;
  the item becomes live if externalization ever writes to disk.
- **One injection framing everywhere** and **a provenance suffix on recall
  hits**. Both are cheap, and both are cosmetic until a live case shows the
  model misreading recovered text as instructions or as current state.
- **A staleness mark on recalled file content.** When recall returns text about a
  path that a later tool call in the same session wrote or edited, say that the
  text may be out of date. The signal would come from the stored tool calls,
  because a descriptor's hash covers the text the tool returned and not the file
  on disk. Deferred until a real session shows the model acting on outdated
  recalled text.
- **Splitting the redactor into a pattern-only mask and an assignment mask**, so
  the diagnose bundle can mask every string in a metrics row rather than only the
  keys `FOREIGN_TEXT_FIELDS` names. Deferred because the allowlist is correct
  today: every writer of provider text uses `error`, which is on the list. The
  item becomes live the first time a metrics writer puts foreign text under a new
  key.

## Names

**All three packages are unscoped.** `pi-lossless` is the Pi adapter,
`opencode-lossless` is the OpenCode v2 adapter, and `lossless-core`
is the engine. A `@stainless-code/` scope arrives only on a real collision, and
then it arrives once, for every package at the same time. `pi-lossless` 0.1.0 and `lossless-core` 0.1.0 are
published; `opencode-lossless` is pending its first release. The unscoped `lossless` on npm is an unrelated published
package, which is what the harness prefix is for; and the docs app is already
scoped and private (`@stainless-code/lossless-docs`), so scoping stays a
decision available rather than one made by accident. What would force the scope
is a squat on any of the four names, or a cost that
the engine's adjacency to the unrelated `lossless` package inflicts on a consumer
of the published engine.

**The core names no host SDK.** The port is `packages/core/src/host.ts`,
`packages/pi/**` is the only Pi-aware code, `packages/opencode/**` is the
only OpenCode-aware code, and a check over
`packages/core/src/**` fails on the first host import. The OpenCode adapter
validates the boundary from a second side: its published bundle and
declarations carry no host import, and a compile-time guard pins its local
API subset against the real host types.

## Rejected / already-superseded

- **better-sqlite3**: we stay on `node:sqlite` (zero native dependencies).
- **Per-message ingestion hooks** (`message_end`): the idempotent `turn_end`
  batch plus the `session_start` backfill covers the same ground with fewer hook
  invocations.
- **`session_fork` / `session_switch` events**: they do not exist in current Pi,
  so there is nothing to port.
- **Single-knob `smartZone` as a derivation of the token pair**: adopted as
  OR-mode vocabularies instead; no granularity was taken away.
- **A `@stainless-code/` scope for the harness packages before a collision**: the
  names are free, and the scope is a one-commit migration whenever it is wanted.
- **Renaming the packages to `lossless`**: the name is held by an unrelated
  published package.
