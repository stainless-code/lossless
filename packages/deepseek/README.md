# deepseek-lossless

**Lossless Context Management (LCM) for the DeepSeek harness (`dsh`).**

It stores every message of every session, word for word, in one SQLite file per session. It
gives the harness the summaries it compacts with, and the agent the tools to read again what a
compaction took out of its context.

The harness is a developer preview, and so is this plugin. With a real model it was tried once: one
made-up conversation with `deepseek-flash` ([what came out](#tried-with-a-real-model)). Everything
else here was tried with a stand-in that answers in place of a model.

## What it costs

**With this plugin a long session costs more than with the harness alone.** Its old messages go to
a summarizer in many small requests, and those are paid in full, while the harness asks once for
each compaction and mostly pays the low price for cached input.

An estimate for one very long session: 2.1 million tokens in a window of 1 million, with two
compactions. Only what the summaries cost, in US dollars:

| Model             | The harness alone | With the plugin |
| ----------------- | ----------------- | --------------- |
| `deepseek-flash`  | $0.01             | about $0.60     |
| `deepseek-v4-pro` | $0.07             | about $2.20     |

**On `deepseek-v4-pro`, let `deepseek-flash` write the summaries: $0.55 instead of $2.12.** That is
one setting:

```yaml
- id: deepseek-lossless
  config:
    summarizer: [deepseek-official/deepseek-flash]
```

It goes into the `cordis.patch.yml` of your profile, for the profile `web` that is
`~/.dsh/profiles/web/cordis.patch.yml`. If nothing but `[]` stands below the comments there, put it in the
place of that. Without it the default `["auto"]` is in force, and the
model of the session writes them.

The conversation itself comes on top and costs the same in both cases, here about $1.25 and $8.20.
A session that stays below 70% of the way to a compaction pays for no summaries, unless you type
`/compact`. In a window of 1
million tokens the harness compacts at 900,000, so they begin at 630,000. What every session has more
are about 1,000 tokens in each request, which describe the tools, and mostly come from the cache.

What you get for it: the agent can read every word again that was taken out of its context, no message
is summarized over and over again, and in a large window most of the summaries are there before a
compaction needs them.

How to pay less:

- `prepareAt: 1` turns off the summaries ahead of time. In a long session the harness then writes
  its own summary, because too much is missing. Everything is still stored, and the agent can
  still search and read it.
- `summarizer` names a cheaper model than the one of the session, as above.

<details>
<summary>How this was estimated</summary>

The requests were counted with a stand-in model on 31 December 2026, for a made-up conversation of
short messages and tool results of up to 12,000 tokens: about 490 requests with 1.7 million input
tokens with the plugin, 2 requests with 1.9 million without it. The prices are those of
[DeepSeek's price list](https://api-docs.deepseek.com/quick_start/pricing) of the same day, outside
its peak hours. In peak hours everything costs twice as much.

Assumed, not measured: 600 tokens of thinking for each request of the plugin, and summaries of 400
tokens ($0.55 and $2.12) or of 15% of what they stand for ($0.62 and $2.34). For the harness, 6,000
output tokens for each request. The harness finds its input in the cache but for the newest messages,
the plugin finds nothing there. If a model thinks much longer, it costs more: at the limit of every
answer, an earlier count with 788 requests came to $2.97 and $10.17. The price of the conversation
counts all its new tokens as input.

In the run with the real `deepseek-flash`, a request took 730 output tokens on average, thinking and
summary together. That is less than the 1,000 assumed here.

</details>

## Tried with a real model

Once, on 1 January 2027: a made-up coding conversation of 49 turns with `deepseek-flash`, in a window
set to 131,072 tokens so that it has to compact. Then 36 questions about it, first without tools, then
with them, when the files were gone.

- It compacted three times, each time with the summaries of the plugin. The provider refused nothing.
- **33 of 36 right from the context alone, and 36 of 36 with the tools.** The three that were missing
  had been lost in a compaction, and the tools found them.
- The session cost $0.14. Half of that, $0.07, were 97 requests for summaries.
- At its three compactions, a user would have waited 41, 45 and 31 seconds. The turns followed each other
  without a pause, so there was hardly any time to summarize ahead. With pauses it should be less, but
  that was not measured.

**This does not show that it is better than the harness alone.** That was tried with the same
conversation and had 31 of 36 right for $0.04, but the model read only parts of the long outputs there.
So that session never became long enough to compact, and the 5 missing answers were in parts that it
had not read.

Not tried with a real model: `deepseek-v4-pro`, a second model as `summarizer`, forks, subagents, a
session in the full window of 1 million tokens, and the work of real people.

## Install

```sh
dsh plugin --profile web add deepseek-lossless
```

This needs `pnpm`. Use the name of your own profile instead of `web`. The plugin works from the next
start on, in new sessions and in old ones.

The harness is a developer preview and changes often. This version was tested with
`dsh` 0.4.0-rc.2. Any later 0.4.0 is accepted too, but not tested. Older and newer versions of `dsh` skip the plugin
and say so when they start.

## Remove

End `dsh`, then:

```sh
dsh plugin --profile web remove deepseek-lossless
```

Do this for each profile that has the plugin. `dsh` then writes the summaries of its compactions itself
again. A setting for the plugin in `cordis.patch.yml` does no harm and can stay.

**Your old sessions still open and go on.** A session that was compacted with the plugin keeps the
summary it has. That summary usually names the `lcm_*` tools, which are gone, so the agent can no
longer read the messages behind it with them. The next compaction by the harness replaces it with a
summary of its own. The harness still has the whole conversation in its own log.

**What was stored stays on your disk,** in `~/.dsh/lossless` (`$DSH_HOME/lossless` if you have set
`DSH_HOME`), or in the folder that `sidecarDir` names. It is your conversations in plain text, and the
exports that you gave no name. Without the plugin nothing more is added there, and a session that you
delete in the harness keeps its file there.

Delete the folder yourself if you do not need it any more, but not while another profile still uses
the plugin. If you chose the folder with `sidecarDir`, look first whether it holds other files too.

If you keep the folder and add the plugin again, the summaries you paid for are still there. What was
said in the meantime is stored the next time you open that session.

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
where `dsh` runs and in `/lcm status`, and the plugin tries again after a pause. Later it reads
what is missing from the harness's own log. If the fault lasts until `dsh` ends, that happens the
next time you open the session, so the file of a session that you never open again stays
incomplete. The plugin also says so when a new version of the harness writes messages in a way
that this version does not know.

## What happens when the harness compacts

The harness decides when to compact, and what. The plugin does not make it compact earlier. When it asks a model for a summary, the plugin
answers instead: with the summaries it already has, and with new ones for the messages that none
of them tells of yet. A message goes to a summarizer once. Later only its summary can be merged
with others, while the harness on its own summarizes its last summary again every time. The recent messages that the harness quotes beside the
summary stay as they are.

This works in every profile and with every preset, without changing one of them. `/compact`
gets the same summaries.

### Forks, side chats and subagents

A session that begins as a copy of another one also gets the summaries of what it copied, so
they are not paid for twice, and the ids in its text lead to the right ones. The harness does not
always say where a copy comes from. The plugin then compares it with the other files, word for word
and the newest first, for two seconds at most. If it finds none that fits, the copied summary stays
as it is, and the messages behind it are summarized again.

While the first session is being summarized, its copies wait and then take over the result.

### Ahead of time

So that the harness does not have to wait, old messages are summarized while the conversation
goes on. This begins at 70% of the way to the compaction that the harness makes by itself, and
goes on in the background, one part after the other. The newest messages, 20,000 to 40,000 tokens
in a large context window and fewer in a small one, are left for the compaction. It summarizes them while you wait, which took 30 to 45 seconds in the
[run with a real model](#tried-with-a-real-model). A model that fails is asked again three times, then after ten
minutes, and the terminal says so once. A message that no model can summarize does not hold up the
ones behind it. When a session is closed in the middle, the running part is finished and kept, as
long as `dsh` itself goes on.

When the harness compacts in the meantime, it waits for the running part, and no other one begins.

`dsh --profile headless` ends with its answer, and what is not finished then would be paid for and
lost. So nothing is summarized ahead there.

If you have told the harness to compact earlier than it does by itself, lower `prepareAt` too.

### When the harness does it

The harness writes its own summary, as if the plugin were not there, when

- there is too little to be worth several requests,
- more is missing than `summarizerTokensPerPass` allows, for example after a late install into a
  long session,
- the summarizer fails or does not answer, if only for one part,
- the summaries are more than four times as long as `summaryTokens` and cannot be merged, or
- anything else goes wrong.

The plugin never hands over a summary with a hole in it. The parts that were already summarized
are kept, also when you cancel a compaction. If a summarizer did not say anything for more than a
minute, the harness writes its own summary for the next hour, instead of waiting for it each time. A
model that answers slowly, or with an error, does not cause that.

A summary by the harness is kept, word for word, in front of the later ones of the plugin, until the
plugin has summarized the same messages itself. Then its own take that place. In a long session this
happens ahead of time, like everything else.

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

| Command              | What it does                                                                                                                                                                        |
| -------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `/lcm status`        | What is stored of this session and where, who wrote the summaries of its compactions, and what has gone wrong since `dsh` started                                                   |
| `/lcm export [file]` | Writes the messages and summaries of this session to a file, not masked. Without a name it lands beside the stored sessions                                                         |
| `/lcm import <file>` | Takes such a file into a new session. The agent can then search and read it. It does not become part of the conversation                                                            |
| `/lcm gc`            | Lists the files of sessions that were deleted while the plugin was not running. `/lcm gc --apply` writes what was listed to export files, one for each session, and then deletes it |

`/lcm gc` takes a file only when it is certain that the session was deleted: its folder is gone,
while the folder of its project is still the same one. So it takes nothing while the harness's
folder is moved or not mounted, or when another machine or another home of `dsh` had the session too.
A session with an empty or damaged log stays, and so does a copy that you made of a file. `/lcm gc`
says how many files it keeps, and why. The export files lie beside the stored sessions and are not
masked. `/lcm import` reads one into a new session. Delete them yourself if nothing should be left.

Some files stay for good, because nobody can be sure about them any more: when the folder of the
project was deleted too, or another machine had the session, also this one under an older host name.
`/lcm gc` lists them by name. If you do not need one, end `dsh` and delete `<name>.sqlite` yourself,
with `<name>.sqlite-wal` and `<name>.sqlite-shm` if they are there. Do not do it if its folder is only
away, for example on a drive that is not connected: then the summaries would be lost.

They are there wherever the harness takes slash commands, such as in the web client. `dsh headless`
and `dsh acp` take none. The harness has no place where a plugin can
show a problem by itself, so in the web client `/lcm status` is where you see it.

## When it asks a model

- Ahead of time, from 70% of the way to a compaction on (`prepareAt`). All older messages then go
  to a summarizer, also when the compaction never comes.
- At a compaction, for what is still missing.
- For `lcm_expand_query`, up to 6 times for one call, when the agent decides to use it. The other
  tools ask no model.

The requests go to the model of the session, unless you name another one.

## Limits

- One conversation with one real model ([above](#tried-with-a-real-model)) says little about how good
  the summaries are in general, and nothing about other models.
- Storing makes the harness write its own log more often. 30 tool calls in a row took about half a
  second longer with a model that answers at once, and the log grew by 12%.
- macOS and Windows take `A` and `a` in a file name for the same. If you name sessions yourself
  (`--session-id`) and two ids differ only in that, `dsh` can write only one of them there. The plugin
  says so, and stores the other one only when that session ends. The ids that `dsh` makes have no
  capitals.
- Not tried on Windows. On macOS only the tests ran.

## Settings

| Key                       | Default                                 | Meaning                                                                                                                                                                            |
| ------------------------- | --------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `sidecarDir`              | `$DSH_HOME/lossless`, `~/.dsh/lossless` | Folder for the files, one for each session                                                                                                                                         |
| `summaryTokens`           | `1500`                                  | Tokens that the summaries of one compaction should take together. At most it is four times as many                                                                                 |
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
