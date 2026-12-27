---
"lossless-core": patch
"pi-lossless": patch
---

Load on Bun without a transpiling loader. The diagnose bundle's host version lookup imported `findPackageJSON` from `node:module`, which Bun does not export, so importing `lossless-core` on Bun, or compiling `pi-lossless` into a Bun executable, failed with a `SyntaxError` before any code ran. The lookup now walks `node_modules` itself. Pi's own extension loader hid the gap, so a normal Pi install was not affected. Bun 1.4.0 is the oldest version that works, because the store needs `node:sqlite`. No config key, migration or metric row changes.
