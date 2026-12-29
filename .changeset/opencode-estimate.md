---
"opencode-lossless": patch
---

Estimate the compacted request when OpenCode has no token count. When the newest answer carried no usage record, the plugin estimated the full stored history even though it was sending a summary and the recent messages, so a compacted session could read as full and try to compact again. It now estimates what it sends, including a checkpoint it wrote earlier. A checkpoint also stays in use on the turn the model or its window changes, where it was dropped for one request.
