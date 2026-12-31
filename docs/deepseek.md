# The DeepSeek adapter: facts for the docs site

What a docs page can say about `deepseek-lossless`, and what it must not. The
[README](../packages/deepseek/README.md) is the user text; this is the evidence behind it.

## What was tried, and with what

| What                                                                     | How                                                                                                                                                                |
| ------------------------------------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `dsh` 0.4.0-rc.2                                                         | Every test runs on its real services with a stand-in model. The accepted range is `>=0.4.0-rc.2 <0.4.1-0`; on any other version `dsh` skips the plugin and says so |
| `dsh` 0.4.1-alpha.1                                                      | The types and all adapter tests pass. It is not accepted yet                                                                                                       |
| Install                                                                  | `dsh plugin --profile <name> add <package>` with pnpm 10, into the profiles `headless` and `acp`. It adds the plugin to the profile by itself                      |
| `dsh web`, presets `standard` and `ptc`                                  | Storing, `/compact`, compaction by itself, tools, `/lcm`, fork, subagent, side chat through its own package                                                        |
| `dsh web`, preset `chat`                                                 | Storing and compaction. The preset allows only web tools, so the agent has none of ours                                                                            |
| `dsh headless`, `dsh acp`                                                | A long task with several compactions. Every stored message matched the harness's log                                                                               |
| `kill -9` in the middle of a session                                     | 40 times. No stored message that the harness's own log did not have                                                                                                |
| Generated histories: talk, tools, forks, compactions, restarts, failures | After each compaction the conversation tells of every message, and of none twice                                                                                   |

Not tried: a real model, so nothing can be said about the quality of the summaries. A click in the
browser. macOS and Windows. A TUI profile.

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
| Larger parts for the summarizer                          | They would cost fewer requests, but can make the summaries worse. That needs a real model to find out                                                                                      |
