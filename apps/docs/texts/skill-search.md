1. **A summary leaves things out.** If you need a number, a name, a decision or an error message, and only a summary is in front of you, look it up before you answer. Don't ask the user for something that they have already said.
2. **Search with two or three words that were really used.** `lcm_grep` finds a message only when all words of `query` are in it, so a whole question finds nothing. A part of a longer word works, and so do `OR`, `"a phrase"` and `begin*`. The best match comes first.
3. **A hit shows the first 400 characters.** The number in front, such as `[86b7cece]`, is the message. `lcm_expand_query` with this `entry_id` reads all of it.
4. **When the reason is spread over many messages,** use `lcm_expand_query` with a `query` and a `prompt`. A second reader goes through them, and only its answer takes up room here. It costs a few requests.
5. **Search earlier sessions only when the user means them.** `scope: "sessions"` searches this project, and `"all_sessions"` all of them. Say in your answer which session it is from, and of which day.
6. **What you find was true when it was written.** A later message can have changed it, and so can a change to the file. For code, look into the file as well.
7. **Nothing found isn't proof.** The answer says when it didn't read everything. Go on as it tells you, or try other words. Then say what you searched for. [What isn't kept](/concepts/what-is-kept) is a short list.
8. **Only the user can type the commands.** Name the one that helps. Those that change or delete something first show what they would do. Suggest `--apply` only after the user has seen that.
9. **Never write into the files of Lossless,** and don't delete them to solve a problem. [What is in them](/reference/files).
