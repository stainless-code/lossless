---
"lossless-core": patch
"pi-lossless": patch
---

**A fork in Pi begins with the summaries of the session that it was copied from.**

Until now, `/fork`, `/clone` and `pi --fork` began with an empty store. So a fork of a long session sent
the whole history with every request, until it had paid for the same summaries again. Now it takes over
each summary whose messages are all in the fork, and its first request begins with the same text as the
last one of the original session, so the provider's cache can go on. The original session is only read.
