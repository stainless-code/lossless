---
"opencode-lossless": patch
---

Use the model that the option `summarizer` names. The plugin asked OpenCode for a lookup that its plugin interface does not have, so it always used the model of the session. It now looks the name up in the model list, when the first summaries are needed. `"provider/model#variant"` works too, also for two variants of one model in a chain. If you have set `summarizer`, summaries move to that model with this version, and so does their cost.

If OpenCode does not list the model, the plugin says so once in the server output and uses the model of the session.

An option the plugin does not know, or a value it cannot use, was ignored without a word. Each one is now named in the server output at the start and in `/lossless-status`. No config key or migration changes.
