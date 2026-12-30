---
"lossless-core": minor
"pi-lossless": patch
"opencode-lossless": patch
---

A search over past sessions reaches the 300 newest ones, instead of 20, and still ends after 1.5 seconds. It asks the index of all of them first. Then it reads the text itself in the newest 20, for a part of a longer word. It reads the text of the others too, for as long as there is time, when the index found nothing but earlier searches for the same words, or when the query is in Chinese, Japanese, Korean, Thai or another script in which the index often misses a word.

**OpenCode:** the scope `sessions` finds sessions of the same project only, as it does in Pi. Until now it found those of every project. Worktrees and clones of a repository are one project. A session whose project OpenCode cannot tell, such as a deleted one, is left out and counted in the answer. The scope `all_sessions` still searches everything.

The answer says how many sessions were not searched, and in how many only the index was asked, so "No matches" is not claimed for text that was not read. It also says how to go on.

For code that uses `lossless-core` directly: `searchSessions` answers `stopped`, `readInFull` and `textStopped` instead of `truncated`, and `listSessions` lists every session unless it gets a `limit`. `walkSessions` and `sessionWalkNotes` are new.
