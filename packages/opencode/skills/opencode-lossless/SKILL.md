---
name: opencode-lossless
description: "Use in an OpenCode v2 session that has opencode-lossless: when something was said earlier and only a summary is left, search the exact words with lcm_grep, lcm_describe, lcm_expand or lcm_expand_query. Also for /lossless-status, report, diagnose, dump, pass, heal, backup, export, import, gc and migrate, and for its options in opencode.json."
license: MIT
metadata:
  type: composition
  library: "opencode-lossless"
  library_version: "0.1.16"
requires:
  - lossless
sources:
  - stainless-code/lossless:packages/opencode/src
  - https://stainless-code.com/lossless/agents/opencode
  - https://stainless-code.com/lossless/reference/tools
---

# Lossless in OpenCode

`opencode-lossless` keeps the text of a session in a file on this computer, from its install on. When the context gets full, the old part is replaced by short summaries. They look like `[lcm:summary #18 …]`, and the messages behind them can be searched and read, word for word.

## When something is only in a summary

<!-- text: skill-search -->

1. **A summary leaves things out.** If you need a number, a name, a decision or an error message, and only a summary is in front of you, look it up before you answer. Don't ask the user for something that they have already said.
2. **Search with two or three words that were really used.** `lcm_grep` finds a message only when all words of `query` are in it, so a whole question finds nothing. A part of a longer word works, and so do `OR`, `"a phrase"` and `begin*`. The best match comes first.
3. **A hit shows the first 400 characters.** The number in front, such as `[86b7cece]`, is the message. `lcm_expand_query` with this `entry_id` reads all of it.
4. **When the reason is spread over many messages,** use `lcm_expand_query` with a `query` and a `prompt`. A second reader goes through them, and only its answer takes up room here. It costs a few requests.
5. **Search earlier sessions only when the user means them.** `scope: "sessions"` searches this project, and `"all_sessions"` all of them. Say in your answer which session it is from, and of which day.
6. **What you find was true when it was written.** A later message can have changed it, and so can a change to the file. For code, look into the file as well.
7. **Nothing found isn't proof.** The answer says when it didn't read everything. Go on as it tells you, or try other words. Then say what you searched for. [What isn't kept](https://stainless-code.com/lossless/concepts/what-is-kept.md) is a short list.
8. **Only the user can type the commands.** Name the one that helps. Those that change or delete something first show what they would do. Suggest `--apply` only after the user has seen that.
9. **Never write into the files of Lossless,** and don't delete them to solve a problem. [What is in them](https://stainless-code.com/lossless/reference/files/opencode.md).

<!-- end -->

`lcm_expand` reads messages directly into this session, by `id` of a summary or by `entry_id`. For a lot of text, `lcm_expand_query` is better.

## Commands

<!-- page: reference/opencode-commands#top -->

OpenCode gives a plugin no way to show you a text. So the answer goes to the model as a message, and the model tells it to you. **Each command costs one request**, and its answer stays in the session. Where an output begins a path with `~/`, the program prints the whole path.

| Command              | What it does                                         | Writes                   |
| -------------------- | ---------------------------------------------------- | ------------------------ |
| `/lossless-status`   | What is kept for the open sessions                   |                          |
| `/lossless-report`   | What happened, from the log                          |                          |
| `/lossless-diagnose` | Checks the store, and makes a block for a bug report | A file with `--save`     |
| `/lossless-dump`     | The summaries and samples from the store             | A file with `--save`     |
| `/lossless-pass`     | Writes the summaries now                             | The store                |
| `/lossless-heal`     | Shows summaries that were cut off                    | The store with `--apply` |
| `/lossless-backup`   | Copies the store                                     | A file beside the store  |
| `/lossless-export`   | Writes the session out as text                       | A file                   |
| `/lossless-import`   | Reads such a file in                                 | The store                |
| `/lossless-gc`       | Shows old stores whose session is gone               | Deletes with `--apply`   |
| `/lossless-migrate`  | Shows stores of an older version                     | Upgrades with `--apply`  |

`/lossless-pass` and `/lossless-heal --apply` ask a model for summaries as well. What changes or deletes something only shows it first, until you add `--apply`.

A file name alone begins where the server of OpenCode was started, and for the one in the background that is your home folder. So give each command that reads or writes a file the whole path.

<!-- end -->

## Settings

<!-- page: reference/opencode-settings -->

The settings are options of the plugin. They go into the `opencode.json` that you have, into its entry for the plugin. You only write what should be different:

`opencode.json`:

```json
{
  "plugins": [
    {
      "package": "opencode-lossless",
      "options": { "swapAtRatio": 0.5, "recutAtRatio": 0.7 }
    }
  ]
}
```

`~/.config/opencode/opencode.json` counts for all projects, and an `opencode.json` in your project only there.

## When the old part is replaced

| Option             | What it does                                                            | Default  | Allowed                   |
| ------------------ | ----------------------------------------------------------------------- | -------- | ------------------------- |
| `swapAtRatio`      | The share of the context at which the old part is replaced              | `0.7`    | Above 0, up to 1          |
| `recutAtRatio`     | The share at which it is cut again                                      | `0.85`   | Above 0, up to 1          |
| `smartZone`        | One number of tokens for both. The second line is 18% above it          |          | Above 0                   |
| `zones`            | These for each model, and there also `swapAtTokens` and `recutAtTokens` |          |                           |
| `keepRecentTokens` | How much at the end stays as it is                                      | `20000`  | A whole number, 1 or more |
| `contextWindow`    | How much fits, when OpenCode doesn't know the model                     | `128000` | A whole number, 1 or more |
| `assembly`         | With `false`, nothing is replaced and only the search is left           | `true`   |                           |

[When the old part is replaced](https://stainless-code.com/lossless/settings/when-to-replace/opencode.md) has examples.

## Summaries

| Option                    | What it does                                                                                          | Default  | Allowed                    |
| ------------------------- | ----------------------------------------------------------------------------------------------------- | -------- | -------------------------- |
| `summarizer`              | Which model writes them. `auto` is the one of your session                                            | `"auto"` | A name, or a list          |
| `summaryTokens`           | How long the summaries together should be                                                             | `1500`   | A whole number, 1 or more  |
| `mechanicalTools`         | Tools whose output no model gets                                                                      | `[]`     | Names of tools             |
| `summarizerTokensPerCall` | The most that one request may use                                                                     | `60000`  | A whole number, 1 or more  |
| `summarizerTokensPerPass` | The most that one pass may use                                                                        | `250000` | A whole number, 1 or more  |
| `summarizerTokensPerHeal` | The most that one `/lossless-heal --apply` may use                                                    | `120000` | A whole number, 1 or more  |
| `healSourceTokens`        | How much one request of a repair reads. Without it, 8 times `summaryTokens`, between 3,000 and 24,000 |          | A whole number, 1 to 24000 |

A name is `provider/model`, or `provider/model#variant`.

OpenCode doesn't tell how many tokens a summary used. So Lossless holds these limits with its own estimate.

## The rest

| Option            | What it does                                             | Default                     | Allowed                   |
| ----------------- | -------------------------------------------------------- | --------------------------- | ------------------------- |
| `enabled`         | With `false`, the plugin does nothing at all             | `true`                      |                           |
| `sidecarDir`      | Where the files are kept                                 | The folder for all sessions | A path                    |
| `readerTimeoutMs` | After how many milliseconds the second reader is stopped | `120000`                    | A whole number, 1 or more |

## If something is wrong in it

An option that doesn't exist, or a value that isn't allowed, is left out, and the default counts. The output of the OpenCode server names it at the start, and so does `/lossless-status`: `LCM options: … has no effect`. To see what counts, type `/lossless-diagnose` and look at the line `assembly`.

In Pi, there are settings that OpenCode doesn't have: masking can't be turned off, and long files get no description.

<!-- end -->

## Questions that come up

<!-- questions: 12 -->

**Why has nothing been replaced yet?**
The context isn’t full enough. Up to 70% of it, Lossless replaces nothing, and `/lcm status` in Pi says `projection: none`. It says so for one more request after that, because the summaries have to be written first. If you want it earlier, [move the line](https://stainless-code.com/lossless/settings/when-to-replace/opencode.md).

**What does “(clamped)” mean?**
Your numbers don’t fit the context of this model. The old part is replaced at 90% at the latest, and again at 95% at the latest. If you asked for more, Lossless took these. [When the old part is replaced](https://stainless-code.com/lossless/settings/when-to-replace/opencode.md) shows what your numbers come to.

**Why does it say that a summary is only cut text?**
An older version put cut text there, because the model for the summaries didn’t answer. The model doesn’t see most of these messages, but they are stored. [A repair](https://stainless-code.com/lossless/guides/repair-summaries/opencode.md) writes the summaries again. It first tells you how many requests that takes.

**Why does OpenCode stand still for minutes?**
Perhaps the model that writes the summaries doesn’t answer. OpenCode waits 5 minutes for it, with some models longer, and Lossless asks it once more. `/lossless-report` then has a line `no answer`. Name [another model](https://stainless-code.com/lossless/settings/summary-model/opencode.md), or [make the wait shorter](https://stainless-code.com/lossless/settings/summary-model/opencode.md).

**Does Lossless change my session?**
Not by itself. It keeps a copy in a file of its own. But when your agent compacts, by itself or because you say so, it takes the summaries of Lossless and writes them into its session, as it does with its own. Those stay there, also when you take Lossless out.

**Does anything leave my computer?**
Lossless sends nothing anywhere by itself. The summaries are written by the model that you use anyway, or by the one that you name, so they get parts of your session. Known kinds of keys are masked before that. [Where it is kept](https://stainless-code.com/lossless/settings/where-it-is-kept/opencode.md) has the details.

**Can I delete the files of Lossless?**
In Pi, yes, except for what you brought in with `/lcm import`. Lossless reads the session again when you open it, and only the summaries have to be written anew. In OpenCode, no: there, these files are the only place that Lossless can read from. What came before OpenCode’s last compaction when you installed Lossless isn’t in them either way.

**What does `aged-unstored` in `metrics.jsonl` mean?**
In OpenCode, a part of the session isn’t in the store yet, so it can’t be replaced. This happens when Lossless was installed in the middle of a session. It adds what is missing before the next request.

<!-- end -->

## A page for each task

Each address is a Markdown file, for OpenCode alone where the agents differ.

<!-- pages -->

- [When the old part is replaced](https://stainless-code.com/lossless/settings/when-to-replace/opencode.md): At 70 percent of the window, at a fixed number of tokens, or different for each model. How to choose, and what the second line at 85 does.
- [Which model writes the summaries](https://stainless-code.com/lossless/settings/summary-model/opencode.md): Let a small model write the summaries, name a second one for when it fails, and skip the model for tools that only make noise.
- [Where it is kept](https://stainless-code.com/lossless/settings/where-it-is-kept/opencode.md): One SQLite file per session, on your computer, readable by you only. What is in the files, what leaves your computer, and how to move the folder.
- [Only search, replace nothing](https://stainless-code.com/lossless/settings/search-only/opencode.md): Keep what was said and let the model search it, while your agent goes on compacting by itself. One setting.
- [The agent forgot something](https://stainless-code.com/lossless/guides/find-something/opencode.md): The plan, a port or an error message is gone from the context. What you type, how the model finds it, and how to get the exact words.
- [Find something from an earlier session](https://stainless-code.com/lossless/guides/earlier-sessions/opencode.md): Ask for a decision from last week. The model searches earlier sessions and reads one message, and nothing comes in by itself.
- [Large files and noisy tools](https://stainless-code.com/lossless/guides/large-files/opencode.md): A log of 60,000 characters fills the context and the summary. What Lossless does with it by itself, and which tools you can tell it to skip.
- [See what it does](https://stainless-code.com/lossless/guides/look-inside/opencode.md): See what the model gets at this moment, how full the context is, what the summaries say and what they cost. In Pi and in OpenCode.
- [A summary was cut off](https://stainless-code.com/lossless/guides/repair-summaries/opencode.md): Older versions put cut text in the place of a summary when the model failed. How to find these places, what a repair costs, and how to do it.
- [A key ended up in the session](https://stainless-code.com/lossless/guides/secrets/opencode.md): The store keeps the key as it was. What is masked on the way to a model, what isn't, and how to remove a session for good.
- [Take a session along](https://stainless-code.com/lossless/guides/another-computer/opencode.md): Copy a session's memory, write it out as text, and read it in on another computer, before you have typed the first message there.
- [Clean up old sessions](https://stainless-code.com/lossless/guides/clean-up/opencode.md): See which files belong to sessions that are gone, delete them with an export first, and know what no search will find afterwards.
- [Remove it and delete everything](https://stainless-code.com/lossless/guides/remove/opencode.md): Uninstall Lossless from Pi or OpenCode with one command, and delete the sessions, the log and the settings that stay on your disk.
- [How Lossless works](https://stainless-code.com/lossless/concepts/how-it-works.md): One store with every message, and a shorter view for the model. What happens before each request, and when a model is called.
- [From messages to summaries](https://stainless-code.com/lossless/concepts/summaries.md): How messages become a summary, eight summaries become one, and how each keeps an address that leads back to the exact words.
- [What is kept, and what isn't](https://stainless-code.com/lossless/concepts/what-is-kept.md): What was said is kept, but not every picture, and a summary leaves things out. An honest list for Pi and for OpenCode.
- [How full is the context?](https://stainless-code.com/lossless/concepts/counting/opencode.md): Lossless counts characters and compares them with what the provider reports. Why two numbers can differ, and which one decides.
- [The rules behind it](https://stainless-code.com/lossless/concepts/principles.md): Never delete to make room, always name the source, fail towards the agent's own way. What each rule means for your sessions.

<!-- end -->

Every parameter of the tools: [https://stainless-code.com/lossless/reference/tools.md](https://stainless-code.com/lossless/reference/tools.md). Everything in one file: [llms-full.txt](https://stainless-code.com/lossless/llms-full.txt).
