---
"lossless-core": patch
"pi-lossless": patch
"opencode-lossless": patch
---

`lcm_grep` finds words in Chinese, Japanese, Korean and Thai, and a part of a name, such as `RefreshGuard` in `tokenRefreshGuard`. The search index splits text only at spaces and punctuation, so such a query found nothing. After the last match of the index, the words are now looked up in the text itself, the newest messages first. The answer lists these matches separately. It also finds text after the first 100,000 characters of a message, where the index ends.

This works in a session, in one summary, for one tool, and over earlier sessions, in Pi and in OpenCode. It ends after one second, or with the time a search over sessions has. The answer then says that it is not complete, and in one session also how to go on, when the dates of the messages allow it.

For code that uses `lossless-core`: `searchSessions` looks into the text only when it gets `redact`. Such hits carry `inText`.
