---
"pi-lossless": patch
---

After a restart, a token count of the whole history is no longer taken for one of the shortened request.
That happened when assembly was switched off for a request before the restart, or the plugin was not
there, and could summarize anew too early.
