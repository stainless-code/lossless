import {
  ingestEntries,
  makeLlm,
  runCompaction,
} from "lossless-core";

import { messageAt, standIn } from "./stand-in.ts";
import { sessions, tools } from "./tools.ts";

const messages = Array.from({ length: 12 }, (_, n) => messageAt(n));
const span = { firstEntryId: "m0", lastEntryId: "m11" };
const store = sessions.for("monday");
ingestEntries(store, messages);
const { token } = store.openRun();
const llm = makeLlm(
  standIn,
  {},
  { session: "monday", span, sink: () => {} },
)!;
await runCompaction(store.forRun(token), { span: messages }, llm);
store.commitRun(token);

// #region code
const call = (
  name: string,
  session: string,
  input: object,
): void => {
  const answer = tools
    .find((tool) => tool.name === name)!
    .run(session, input);
  console.log(
    `${name} ${JSON.stringify(input)}\n${answer.slice(0, 260)}\n`,
  );
};

call("lcm_grep", "monday", { query: "staging port" });
call("lcm_describe", "monday", { id: 1 });
call("lcm_expand", "monday", { entry_id: "m7" });

// The next day, in another session.
sessions.for("tuesday");
call("lcm_grep", "tuesday", {
  query: "staging port",
  scope: "sessions",
});
// #endregion
sessions.close();
