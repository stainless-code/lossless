import {
  describeAnswer,
  expandAnswer,
  grepAnswer,
  grepView,
  LcmStore,
  redactSecrets,
  SidecarStores,
} from "lossless-core";
import type { RecallToolDeps } from "lossless-core";

/** One file for each session, in a folder that only you can read. */
export const sessions = new SidecarStores({ dir: "sessions" });

const deps: RecallToolDeps = {
  storeFor: (session) => (session ? sessions.peek(session) : undefined),
  redact: redactSecrets,
  // With `scope: "sessions"`: the 20 newest files, without this session's own.
  searchPast: (session, query, _, limit) => {
    const found: string[] = [];
    const past = sessions.list(session).slice(0, 20);
    for (const { id, path } of past) {
      const store = new LcmStore(path, { queryOnly: true });
      const hits = grepView(store, redactSecrets, {
        query,
        limit: Number(limit ?? 5),
      });
      if (hits.ok && hits.details.hits)
        found.push(`Session ${id}: ${hits.text}`);
      store.close();
    }
    const text = found.join("\n") || "Nothing in earlier sessions.";
    return { text, hits: found.length, scanned: past.length, skipped: 0 };
  },
};

const text = { type: "string" } as const;
const number = { type: "integer" } as const;

/** Give these to your model, and `run` when it calls one. */
export const tools = [
  {
    name: "lcm_grep",
    description:
      "Search the session. Two or three words that were really used find the most.",
    parameters: {
      type: "object",
      properties: {
        query: text,
        scope: { enum: ["session", "sessions"] },
        limit: number,
      },
      required: ["query"],
    },
    run: (session: string, input: unknown) => grepAnswer(deps, session, input),
  },
  {
    name: "lcm_describe",
    description:
      "What a summary says, and which messages it is made of. id is the N in #N.",
    parameters: {
      type: "object",
      properties: { id: number },
      required: ["id"],
    },
    run: (session: string, input: unknown) =>
      describeAnswer(deps, session, input),
  },
  {
    name: "lcm_expand",
    description:
      "Read the original: the messages of a summary (id), or one message (entry_id).",
    parameters: {
      type: "object",
      properties: { id: number, entry_id: text, char_offset: number },
    },
    run: (session: string, input: unknown) =>
      expandAnswer(deps, session, input),
  },
];
