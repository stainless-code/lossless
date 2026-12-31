---
"opencode-lossless": patch
---

**Version 0.1.11 did not load: the engine was missing in the package.** OpenCode could not start the
plugin, with `Cannot find package 'lossless-core'`. Nothing that is stored was touched. Update to this
version. Every package is now loaded in an empty folder before it is published, so one like this cannot
go out again.
