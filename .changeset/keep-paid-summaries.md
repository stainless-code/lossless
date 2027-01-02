---
"pi-lossless": patch
---

**Summaries that are paid for are no longer lost when Pi ends.**

Pi writes summaries in the background. When it ended meanwhile, all of that pass was thrown away, also the
parts that were finished, and the next start paid for them again. With `pi -p` in a long session that
could happen with every call, without end. Now the finished parts are kept, and `pi -p` waits for the
pass after its answer, for 20 seconds at most.
