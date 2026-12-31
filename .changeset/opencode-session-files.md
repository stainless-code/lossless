---
"opencode-lossless": patch
---

Two sessions no longer share a file when an API client has given them ids that look alike, such
as `ses.a` and `ses_a`, or, on macOS and Windows, `sesA` and `sesa`. Existing files are still
found under their old names, and the ids that OpenCode makes itself keep theirs. Two sessions
that an older version has put into one file stay there together.
