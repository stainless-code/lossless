# The DeepSeek adapter: facts for the docs site

What a docs page can say about `deepseek-lossless`, and what it must not. The
[README](../packages/deepseek/README.md) is the user text; this is the evidence behind it.

## What was tried, and with what

| What                                                                     | How                                                                                                                                                                                                                                                                                                    |
| ------------------------------------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `dsh` 0.4.0-rc.2                                                         | Every test runs on its real services with a stand-in model. The accepted range is `>=0.4.0-rc.2 <0.4.1-0`; on any other version `dsh` skips the plugin and says so                                                                                                                                     |
| `dsh` 0.4.1-alpha.1                                                      | The types and all adapter tests pass. It is not accepted yet                                                                                                                                                                                                                                           |
| Install                                                                  | `dsh plugin --profile <name> add <package>` with pnpm 10, into the profiles `headless` and `acp`. It adds the plugin to the profile by itself                                                                                                                                                          |
| Remove                                                                   | `dsh plugin --profile <name> remove <package>` in `web` and `acp`, with a setting left over and without. `dsh` starts, a compacted session opens and goes on through 3 compactions of the harness, the folder stays as it was. Added again, the plugin stored the 98 messages from the time without it |
| `dsh web`, presets `standard` and `ptc`                                  | Storing, `/compact`, compaction by itself, tools, `/lcm`, fork, subagent, side chat through its own package                                                                                                                                                                                            |
| `dsh web`, preset `chat`                                                 | Storing and compaction. The preset allows only web tools, so the agent has none of ours                                                                                                                                                                                                                |
| `dsh headless`, `dsh acp`                                                | A long task with several compactions. Every stored message matched the harness's log                                                                                                                                                                                                                   |
| `kill -9` in the middle of a session                                     | 40 times. No stored message that the harness's own log did not have                                                                                                                                                                                                                                    |
| Generated histories: talk, tools, forks, compactions, restarts, failures | After each compaction the conversation tells of every message, and of none twice                                                                                                                                                                                                                       |

Not tried: a click in the browser. macOS and Windows. A TUI profile. With a real model everything but
the one run below.

## The run with a real model

1 January 2027, `deepseek-flash`, 49 turns in `dsh acp`, window set to 131,072, one run for each side.
The README has the answers and the prices. What a page must not say, and why:

- **Not "better than the harness alone", and not "3.5 times the price".** `dsh` compacts at the smaller
  one of 90% of the window and 32,768 tokens below it, here 98,304, with and without the plugin. The
  harness alone ended at 83,734, because the model used `tail` and `grep` there after the fifth long
  output. With the plugin it read all of them whole. So the two sides read different things, and only
  one of them compacted.
- **Where the $0.102 more came from:** $0.068 summaries (62% of that is output, mostly thinking), $0.039
  long outputs that only this side read whole, $0.005 for about 31,000 tokens that were no longer in the
  cache after a compaction, and $0.009 less for the rest.
- **Not "a compaction hardly waits".** A user would have waited 41, 45 and 31
  seconds (`compaction/start` to `compaction/summary` in the log of the session). Nobody paused between the
  turns, and the newest messages are always left for the compaction: 20,000 to 40,000 tokens in a
  window this large, fewer in a small one.

## Numbers

- One session of 2.1 million tokens in a window of 1 million, two compactions: see the cost section
  of the README. The script is a stand-in run, the prices are the official ones of the day it names.
- Storing makes the harness write its own log more often. 30 tool calls in a row took about 0.5
  seconds longer with a model that answers at once, and the log grew by 12%.

## What it does not do, and why

| Left out                                                 | Why                                                                                                                                                                                        |
| -------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| Search across sessions                                   | The harness has its own tools for that (`dsh-tool-session-query`), which a user turns on. An earlier draft searched the sessions of every project, a privacy fault that must not come back |
| A second package for the web profile                     | The hook on the model request works in every preset, so no preset has to be copied or changed                                                                                              |
| `/lcm compact`                                           | The harness has `/compact`, and gets our summaries there                                                                                                                                   |
| `dump`, `report`, `migrate`, `diagnose`, `heal`, a skill | The first version has what people need to use it. There are no older stores to migrate                                                                                                     |
| Undo                                                     | The harness removed it after 0.3.0-alpha.1. An old session with a retracted message is stored like a fork                                                                                  |
| The model's reasoning and the system prompt              | Not stored, as in OpenCode                                                                                                                                                                 |
| A problem shown by itself in the web client              | The harness has no place where a plugin can do that. `/lcm status` shows it, and the terminal where `dsh` runs                                                                             |
| Larger parts for the summarizer                          | They would cost fewer requests, but can make the summaries worse. That needs more runs with a real model                                                                                   |
