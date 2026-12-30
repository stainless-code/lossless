---
"lossless-core": patch
"pi-lossless": patch
"opencode-lossless": patch
---

An export now says which messages were undone, and an import marks them again. Before, all marks were lost, so after an import in OpenCode the model could be told what somebody had taken back, and a search found it.

- An import into the session that the file came from also looks at that session, since it can have gone on after the export. In OpenCode that is its history since the last compaction.
- A file from an older version does not have the marks. The import then marks only what the session proves, and says in its answer that others can be missing.
- Older versions can read the new files. They leave the marks out, as before.
