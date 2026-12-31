# deepseek-lossless

**Lossless Context Management (LCM) for the DeepSeek harness (`dsh`).**

It stores every message of every session, word for word, in one SQLite file per session. It
gives the harness the summaries it compacts with, and the agent the tools to read again what a
compaction took out of its context.

This package is being built and is not published yet.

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
where `dsh` runs and in `/lcm status`, and the plugin tries again after a pause. Nothing is lost by that, because it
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

## Tools for the agent

| Tool               | What it does                                                                                              |
| ------------------ | --------------------------------------------------------------------------------------------------------- |
| `lcm_grep`         | Searches all messages of this session, also those that were compacted away                                |
| `lcm_describe`     | Shows one summary: what it covers and what it costs to read that                                          |
| `lcm_expand`       | Reads the messages behind a summary, or one message                                                       |
| `lcm_expand_query` | Lets the model of the session look something up in a conversation of its own, and returns only the answer |

They read the session that calls them and no other one. For past sessions the harness has its
own tools (`dsh-tool-session-query`), which you turn on yourself. After a compaction, the
summary tells the agent which tools lead to the originals. In the preset `ptc` it calls them in
`run_code`. The preset `chat` allows only web tools, so there the summaries come without them.

What the tools return is searched for keys and passwords, and what looks like one is masked. So
is what goes to a summarizer.

## Commands

| Command              | What it does                                                                                                                                                   |
| -------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `/lcm status`        | What is stored of this session and where, who wrote the summaries of its compactions, and what has gone wrong since `dsh` started                              |
| `/lcm export [file]` | Writes the messages and summaries of this session to a file, not masked. Without a name it lands beside the stored sessions                                    |
| `/lcm import <file>` | Takes such a file into a new session. The agent can then search and read it. It does not become part of the conversation                                       |
| `/lcm gc`            | Lists the files of sessions that were deleted while the plugin was not running. `/lcm gc --apply` deletes them for good. It takes no session that still exists |

They work in the terminal and in the web client. The harness has no place where a plugin can
show a problem by itself, so in the web client `/lcm status` is where you see it.

## What it costs

**Installing the plugin causes model requests that the harness alone would not make.** In a
session that reaches 70% of the way to a compaction, all its older messages go to a summarizer,
also when the compaction never comes. A session that stays below costs nothing. Set `prepareAt`
to `1`, and only a compaction asks for summaries.

The requests go to the model of the session, unless you name another one. They replace the
request with which the harness summarizes, but that one reuses the cached conversation, and
these cannot. So the first compaction of a long session usually costs more than without the
plugin. The later ones only pay for what is new.

`lcm_expand_query` asks the model of the session too, up to 6 times for one call, when the agent
decides to use it. The other tools ask no model.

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
