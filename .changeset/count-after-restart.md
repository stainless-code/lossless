---
"opencode-lossless": patch
---

Measure the full history after a restart. The plugin keeps its replacement in memory, so after a restart, a plugin reload or a change of the model the full history goes out again. The plugin took the token count of the last, shortened request for it, saw a small session and replaced nothing: 70,000 tokens were sent and counted as 23,000. When the last count can be about a shortened request and the full history is larger, the plugin now estimates it, with the system prompt and the tools. The next answer brings an exact count again. No config key or migration changes.
