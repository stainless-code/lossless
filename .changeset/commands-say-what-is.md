---
"lossless-core": patch
"pi-lossless": patch
"opencode-lossless": patch
---

Commands say and do what they should:

- `/lcm` without a word is `/lcm status`, as the README says. An unknown word gets the list of subcommands.
- `/lcm report` counts this session only. `/lcm report --all` counts every session in the log, as before.
- `/lcm status`, `/lcm doctor` and `/lcm diagnose` measure against the smaller window when a provider named one. They showed shares of the window Pi believes in, while replacements already used the smaller one.
- A backup is complete, also while another process reads the store. The newest messages could be missing from it, although it said "written". A backup never replaces an existing file, and one that fails now says so. This holds for `/lcm backup` and `/lossless-backup`.
- `/lcm doctor`, `/lcm diagnose` and `/lossless-diagnose` no longer call the store of every other session an orphan. They name only files that are left from a store that is gone, or from a backup that was stopped.

For code that uses `lossless-core` directly: `checkIntegrity` and `integritySnapshot` take no options any more.
