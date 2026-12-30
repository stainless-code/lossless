---
"lossless-core": patch
"opencode-lossless": patch
---

A summarizer that never answers holds up an OpenCode turn for one wait instead of up to eight. One wait is 5 minutes with most models, and 10 with Gemini and DeepSeek. When an answer has begun and then stops, it is 15.

Before, the plugin asked again after each wait. Now it does not ask such a model again in the same pass. The next summarizer in the list gets its turn, and without one OpenCode compacts by itself. If the model has answered other parts, only the missing one is asked once more. Quick refusals, such as a rate limit, are tried again as before.

`/lossless-report` names the reason. Two settings of the provider make the wait shorter: `headerTimeout` until the answer begins, and `chunkTimeout` when it stops in the middle.
