---
"opencode-lossless": patch
---

`/lossless-gc` waits five seconds at most when OpenCode does not answer whether it still has a session. It then keeps the sidecars and says so. When OpenCode refuses to store the mark that gc needs, the server output says so once, with the reason.
