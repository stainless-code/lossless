# opencode-lossless

**Lossless Context Management (LCM) for OpenCode v2. Long sessions keep working past the point where the model would forget, and every verbatim message stays searchable and readable.**

Install it, and the adapter mirrors every prompt, assistant reply, and tool exchange into a per-session SQLite sidecar. The model reads that history back through `lcm_grep`, `lcm_describe`, and `lcm_expand`. With `assembly` true (the default) it also gets `lcm_expand_query`, which answers through a child session without pulling the originals into the parent. With assembly on, the adapter also owns the context boundary. Past the swap point the DAG projection replaces the aged history, and when the host compacts, the adapter hands it the frontier as the checkpoint instead of letting it summarize. When a summarizer gives no answer, OpenCode writes its own summary, and the adapter takes over again at a later compaction. The summary by OpenCode stays in front until the adapter has summaries of the same messages. When it cannot be sure of that, it stays for good. Only a session that the provider compacts itself is left alone, because there is no text to go on from.

This package is the OpenCode v2 adapter over
[`lossless-core`](https://npmx.dev/package/lossless-core), the engine that
ingests the history and builds the summaries. Verified against OpenCode v2 in
live sessions. The plugin loads from its directory, all mirrored text matches
verbatim, and host compactions store the DAG frontier as their checkpoint.

**It asks models on your account.** Once a conversation comes near the swap point, its older
messages go to a summarizer, in many small requests that OpenCode alone would not make: about one
for every 3,000 tokens. In return, the requests of the conversation itself get smaller after the
swap. Which of the two weighs more depends on your model and on what it charges for cached
input. We have not measured it with a real model. Name a cheaper model in `summarizer`, or set
`assembly` to `false` to only store and search.

## Install

```sh
opencode plugin add opencode-lossless
```

The equivalent entry in `opencode.json`:

```json
{
  "plugins": [{ "package": "opencode-lossless" }]
}
```

To keep sidecars inside the project, set `sidecarDir` to `"./.lossless"`.

## Quick start

The plugin needs no configuration. Passive mirroring starts immediately, and swaps begin
once context crosses the swap point. You can install it in a session that is already running.
With `assembly` on, the first request after the install stores the turns before it, back to
the last compaction, and puts a store that an older version filled in the wrong order right. The commands all start with `lossless-*`:

```sh
/lossless-status    # message and compaction summary counts per live sidecar
/lossless-report    # this session's metrics: projection, checkpoint, pass, recall, reader
/lossless-pass      # run one DAG pass over the aged span now, without waiting for the swap
/lossless-heal      # dry-run repair of tainted summaries; --apply spends model calls
/lossless-backup    # copy this session's sidecar beside it
/lossless-export    # write the verbatim transcript and summaries as JSONL (mode 0600)
/lossless-import    # restore rows from an export
/lossless-diagnose  # redacted, pasteable diagnostics block; --save writes it at mode 0600
/lossless-migrate   # upgrade older-schema sidecars in place (dry-run by default)
/lossless-gc        # list sidecars not used for 30 days whose session is gone; then --apply exports and deletes what was listed
/lossless-dump      # read-only dump of this session's sidecar; --include-removed keeps removed rows, --save writes mode 0600
```

`/lossless-gc` deletes a sidecar only when the OpenCode database it asks once had the session
and no longer does, and it writes an export of each one first. A sidecar carries the mark of its
database from the next time its session is used. One without a mark, with the mark of another
database, or of a database that was moved or copied stays, so old leftovers do not go away by
themselves. If no other OpenCode uses the folder, delete one with
`/lossless-gc --session <id> --force --apply`. The sidecar of a session that OpenCode still has
stays in any case. A session that is in two databases which share one folder can lose its sidecar
when you delete it in one of them; the export has all its messages.

The model gets recall tools: `lcm_grep` (search this session, `scope`
`sessions` reaches past sessions of this project and `all_sessions` those of
every project, `role`, `date_start`, `date_end`, and `tool_name`
filter rows), `lcm_describe` (inspect one summary without expanding
it), `lcm_expand` (read the originals a summary covers, `anchor` centers
the listing on one entry), and
`lcm_expand_query` (a bounded child session reads and answers, so the
originals never enter the parent's context).

A summarizer gets 12,000 characters of a message: the first ones, or of a tool result the
first 8,000 and the last 4,000. The summary names what is missing and the `lcm_expand_query`
call that reads it. That call asks the model, usually two to six times. `lcm_expand` reads the same
place without a request, with the same `entry_id` and `char_offset`. In a fork the first call is
refused, and the answer names the `lcm_expand` call that reads the message in the session it was
forked from. `/lossless-heal --apply` reads long messages whole, up to eight windows
for one summary. A summary with more than that keeps the line.

## Config

```json
{
  "enabled": true,
  "sidecarDir": "./.lossless",
  "assembly": true
}
```

The example stores sidecars in the project. Without `sidecarDir`, the plugin uses the global auto-detected path, which holds sessions from every project. The [config reference](https://stainless-code.com/lossless/reference/opencode/config) lists the exact default paths. `sidecarDir` holds one SQLite file per session (0700 dir, 0600 files).
Delete one file to forget that session. `assembly: false` leaves compaction to the host
and drops `/lossless-pass` and `lcm_expand_query`. The
[config reference](https://stainless-code.com/lossless/reference/opencode/config)
documents every other key and its default: thresholds,
summarizer chain and budgets, heal window, and reader timeout.

Summaries use the model of the session. To use a smaller one, name it in `summarizer`, the way
OpenCode spells it: `"provider/model"`, or `"provider/model#variant"`. If OpenCode does not list
that model, the plugin says so once in the server output and uses the model of the session. An
option the plugin does not know, or a value it cannot use, is named in the server output at the
start and in `/lossless-status`.

## Verify

From a checkout of this repo:

```sh
bun run opencode:check   # read-only: host version, config, bundle hash, sidecar counts
bun run opencode:smoke   # one real model call, asserts the verbatim mirror
bun run opencode:compact # compaction gate, makes real model calls
```

## Documentation

|                                                                                 |                                                           |
| ------------------------------------------------------------------------------- | --------------------------------------------------------- |
| [The docs site](https://stainless-code.com/lossless/)                           | How LCM behaves in a session, the config keys, the limits |
| [Commands](https://stainless-code.com/lossless/reference/opencode/command)      | What each `/lossless-*` command does                      |
| [Comparison](https://stainless-code.com/lossless/reference/opencode/comparison) | The competing engines on one set of axes, verified cells  |
| [CHANGELOG.md](./CHANGELOG.md)                                                  | Version history (changesets)                              |

## Credits

- **Lossless Context Management (LCM)**, the algorithmic specification this
  package implements: "Lossless Context Management", Clint Ehrlich and
  Theodore Blackman, Voltropy PBC, <https://papers.voltropy.com/LCM>.
- **"Smart zone"**, the framing that model quality degrades at a token
  budget, not at the context-window limit, Matt Pocock, AI Coding
  Dictionary, <https://www.aihero.dev/ai-coding-dictionary/smart-zone>.
- All code is an original implementation written from the paper's spec.

## License

MIT, see [LICENSE](./LICENSE).
