---
"opencode-lossless": patch
---

**In OpenCode, no message is lost when an older version of the plugin runs in between.** The case is
rare: OpenCode compacted a session while the plugin was off, so its summary stays in front of the
text. Then version 0.1.12 made a compaction, and then this version again. 0.1.12 does not note that
older text, so it was taken for text of the plugin itself and dropped, with the messages from the
time off. Now the plugin remembers it.

Better still, do not go back to 0.1.12 in such a session: each of its compactions adds to the text in
front, and that part stays. In a test it had about 10,000 tokens after one of them and 17,000 after two.
