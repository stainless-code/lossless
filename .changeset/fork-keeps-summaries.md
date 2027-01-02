---
"lossless-core": patch
"pi-lossless": patch
---

**A fork in Pi begins with the summaries of the session that it was copied from.**

Until now, `/fork`, `/clone` and `pi --fork` began with an empty store. So a fork of a long session sent
the whole history with every request, until it had paid for the same summaries again. Now it takes over
each summary whose messages are all in the fork. A fork of everything then goes on where the original
session was, so the provider's cache can go on too. The original session is only read.
