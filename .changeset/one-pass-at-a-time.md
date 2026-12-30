---
"lossless-core": patch
"opencode-lossless": patch
---

OpenCode: a session is summarized by one pass at a time. OpenCode prepares its compaction early, and the plugin then started a second pass beside its own background pass. Both asked the model about the same part of the conversation, and somebody paid twice. The compaction and `/lossless-pass` now wait for a pass that is running, and then do only what is missing. If the running pass gets nowhere for 30 seconds, they go on by themselves.
