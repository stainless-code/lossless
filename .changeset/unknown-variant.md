---
"opencode-lossless": patch
---

Say so when the option `summarizer` names a variant that the model does not have, such as `"provider/model#nope"`. All summaries went to the model of the session without a word. The server output now names it once, like a model that does not exist.
