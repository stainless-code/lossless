---
"lossless-core": patch
"opencode-lossless": patch
---

A summarizer that never answers holds up an OpenCode turn for two waits instead of up to eight. One wait is 5 minutes with most models, and 10 with Gemini and DeepSeek. When an answer has begun and then stops, it is 15.

- After calls side by side that nobody answers, the plugin asks once more with a single call, since the model can still be loading. If that one waits in vain too, the model is not asked again in the same pass.
- The next summarizer in the list then gets its turn. Without one, OpenCode compacts by itself.
- If the model has answered other parts, only the missing one is asked once more.
- Quick refusals, such as a rate limit, are tried again as before.

`/lossless-report` names the reason. Two settings of the provider make the wait shorter: `headerTimeout` until the answer begins, and `chunkTimeout` when it stops in the middle.
