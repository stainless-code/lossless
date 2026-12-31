# deepseek-lossless

**Lossless Context Management (LCM) for the DeepSeek harness (`dsh`).**

This package is being built and is not published yet. So far it stores every message of
every session, word for word, in one SQLite file per session, and gives the harness the
summaries it compacts with.

The harness is a developer preview and changes often. This version was tested with
`dsh` 0.4.0-rc.2. Any other line than 0.4.0 skips the plugin and says so when it starts.

## What is stored

- What you write, what the model answers, each tool call and its full result, also when the
  harness shortens the result later. Notes that the harness adds to the conversation are
  stored too, and are not taken for your words.
- Images and files by name and size. The harness keeps their content.
- Not stored: the system prompt and the model's reasoning.

You can install it at any time: a session that already exists is stored from its first
message the next time it is open.

A message is stored once the harness has it on its own disk. When you delete a session in the
harness, its file goes too.

If the messages cannot be stored, the session goes on. The reason appears once in the terminal
where `dsh` runs, and the plugin tries again after a pause. Nothing is lost by that, because it
reads the rest from the harness's own log later. It also says so when a new version of the
harness writes messages in a way that this version does not know.

## What happens when the harness compacts

The harness decides when to compact, and what. When it asks a model for a summary, the plugin
answers instead: with the summaries it already has, and with new ones for the messages that none
of them tells of yet. A message goes to a summarizer once. Later only its summary can be merged
with others, while the harness on its own summarizes its last summary again every time. The recent messages that the harness quotes beside the
summary stay as they are.

This works in every profile and with every preset, without changing one of them. `/compact`
gets the same summaries.

### Forks, side chats and subagents

A session that begins as a copy of another one also gets the summaries of what it copied, so
they are not paid for twice, and the ids in its text lead to the right ones. The harness does not
always say where a copy comes from. The plugin then compares it with the files of the 300 newest
sessions, word for word. If none of them fits, the copied summary stays as it is.

### Ahead of time

So that the harness does not have to wait, old messages are summarized while the conversation
goes on. This begins at 70% of the way to the compaction that the harness makes by itself, and
goes on in the background, one part after the other. The newest messages, about 20,000 tokens,
are left for the compaction. A model that fails is asked again three times, then after ten
minutes, and the terminal says so once. When a session is closed in the middle, the running part
is finished and kept, as long as `dsh` itself goes on.

If you have told the harness to compact earlier than it does by itself, lower `prepareAt` too.

### When the harness does it

The harness writes its own summary, as if the plugin were not there, when

- there is too little to be worth several requests,
- more is missing than `summarizerTokensPerPass` allows, for example after a late install into a
  long session,
- the summarizer fails or does not answer, or
- anything else goes wrong.

Such a summary is kept, word for word, in front of the later ones of the plugin. Its messages
are not paid for a second time.

If another plugin answers the same request, the one that was mounted first wins.

`metrics.jsonl` in the same folder says for each compaction who wrote the summary, and why. It
holds numbers, ids and error messages, no conversation, and stays when a session is deleted.

### What it costs

**Installing the plugin causes model requests that the harness alone would not make.** In a
session that reaches 70% of the way to a compaction, all its older messages go to a summarizer,
also when the compaction never comes. A session that stays below costs nothing. Set `prepareAt`
to `1`, and only a compaction asks for summaries.

The requests go to the model of the session, unless you name another one. They replace the
request with which the harness summarizes, but that one reuses the cached conversation, and
these cannot. So the first compaction of a long session usually costs more than without the
plugin. The later ones only pay for what is new.

## Settings

| Key                       | Default                                 | Meaning                                                                                                                                                                            |
| ------------------------- | --------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `sidecarDir`              | `$DSH_HOME/lossless`, `~/.dsh/lossless` | Folder for the files, one for each session                                                                                                                                         |
| `summaryTokens`           | `1500`                                  | Tokens that the summaries of one compaction may take together                                                                                                                      |
| `prepareAt`               | `0.7`                                   | Share of the way to a compaction after which old messages are summarized ahead. `1` turns that off                                                                                 |
| `summarizer`              | `["auto"]`                              | Models that write the summaries, as `provider/model`. The next one is asked when one fails. `auto` is the model of the session, or the one that the harness is set to compact with |
| `summarizerTokensPerCall` | `60000`                                 | Tokens that one request may cost                                                                                                                                                   |
| `summarizerTokensPerPass` | `250000`                                | Tokens that all requests for one part, or for one compaction, may cost together                                                                                                    |
| `mechanicalTools`         | `[]`                                    | Tools whose calls and results are shortened instead of summarized                                                                                                                  |

Settings belong to the row `deepseek-lossless` in the profile's `cordis.patch.yml`:

```yaml
- id: deepseek-lossless
  config:
    summarizer: [deepseek-official/deepseek-flash]
```
