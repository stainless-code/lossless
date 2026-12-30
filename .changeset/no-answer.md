---
"lossless-core": patch
"opencode-lossless": patch
---

A summarizer that never answers holds up an OpenCode turn for about 5 minutes instead of 40. OpenCode gives up a call after 5 minutes, and the plugin asked again and again. Now it does not ask such a model again in the same pass. The next summarizer in the list gets its turn, and without one OpenCode compacts by itself. If the model has answered other parts, only the missing one is asked once more. Quick refusals, such as a rate limit, are tried again as before.

`/lossless-report` names the reason. To wait less, set `headerTimeout` in the settings of the provider.
