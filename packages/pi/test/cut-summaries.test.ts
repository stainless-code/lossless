/** A summarizer that gives up in the middle, or never answers: the model must not lose
 * what Pi drops for a summary. Each message has a mark in its middle, where a cut would
 * lose it. */

import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { DatabaseSync } from "node:sqlite";

import { LcmStore, renderFrontier, runCompaction } from "lossless-core";
import { test } from "vite-plus/test";

import { testHomePath } from "../../core/test/support/temp-home.ts";
import mod from "../src/index.ts";

interface Entry {
  id: string;
  type: string;
  [extra: string]: unknown;
}
type Handler = (event: unknown, ctx: unknown) => Promise<unknown>;

const marksIn = (text: string): string[] => [...new Set(text.match(/<m\d+>/g) ?? [])];
const said = (n: number): Entry => ({
  id: `e${n}`,
  type: "message",
  message: { role: "user", content: `${"word ".repeat(1_200)} <m${n}> ${"word ".repeat(1_200)}` },
});
const range = (from: number, to: number): Entry[] =>
  Array.from({ length: to - from + 1 }, (_, i) => said(from + i));

let sessions = 0;
/** Pi with one session and a model that fails from the nth request on. */
function pi() {
  const handlers = new Map<string, Handler>();
  const commands = new Map<string, { handler: (args: string, ctx: unknown) => Promise<unknown> }>();
  mod({
    on: (name: string, handler: Handler) => void handlers.set(name, handler),
    registerTool: () => {},
    registerCommand: (name: string, command: never) => void commands.set(name, command),
  } as never);
  const file = testHomePath(`cuts-${(sessions += 1)}.jsonl`);
  const hash = createHash("sha256").update(file).digest("hex").slice(0, 16);
  const path = testHomePath(".pi", "agent", "lcm", `${hash}.db`);
  const told: string[] = [];
  const model = { failFrom: Number.POSITIVE_INFINITY, asked: [] as string[] };
  const ctxOf = (entries: Entry[]) => ({
    hasUI: true,
    ui: { notify: (text: string) => told.push(text), setWidget: () => {} },
    model: { provider: "test", id: "test-model" },
    getContextUsage: () => ({ tokens: 1, contextWindow: 200_000 }),
    sessionManager: {
      getSessionId: () => "cuts",
      getSessionFile: () => file,
      getEntries: () => entries,
      getLeafId: () => entries.at(-1)?.id ?? null,
      getBranch: () => entries,
      buildContextEntries: () => entries,
      buildSessionProjection: () => ({ entries: [] }),
    },
    modelRegistry: {
      find: () => ({ provider: "test", id: "test-model" }),
      complete: async (...args: unknown[]) => {
        const text = JSON.stringify(args);
        model.asked.push(text);
        if (model.asked.length >= model.failFrom) throw new Error("429 too many requests");
        return {
          content: [{ type: "text", text: `ours: ${marksIn(text).join(" ")}` }],
          stopReason: "stop",
        };
      },
    },
  });
  return {
    path,
    told,
    model,
    start: (entries: Entry[]) => handlers.get("session_start")!({}, ctxOf(entries)),
    lcm: (entries: Entry[], args: string) => commands.get("lcm")!.handler(args, ctxOf(entries)),
    /** What Pi takes as its compaction, or undefined when it has to write its own. */
    compact: async (entries: Entry[], kept: string, previousSummary?: string) => {
      const preparation = {
        messagesToSummarize: [],
        turnPrefixMessages: [],
        firstKeptEntryId: kept,
        tokensBefore: 80_000,
        previousSummary,
      };
      await handlers.get("turn_end")!({}, ctxOf(entries));
      const event = { branchEntries: entries, preparation };
      const result = (await handlers.get("session_before_compact")!(event, ctxOf(entries))) as
        | { compaction?: { summary: string } }
        | undefined;
      return result?.compaction?.summary;
    },
  };
}
const compaction = (summary: string, firstKeptEntryId: string): Entry => ({
  id: `c-${firstKeptEntryId}`,
  type: "compaction",
  summary,
  firstKeptEntryId,
  tokensBefore: 1,
});

for (const failFrom of [6, 1]) {
  test(`cuts: Pi writes its own summary when ours fails from request ${failFrom} on`, async () => {
    const { compact, start, model, told, path } = pi();
    const entries = range(1, 25);
    await start(entries);
    model.failFrom = failFrom;
    assert.equal(await compact(entries, "e25"), undefined);
    assert.ok(told.some((text) => text.includes("Pi writes its own")));
    assert.ok(model.asked.length < 16, "it is not asked for every other part");
    const store = new LcmStore(path, { queryOnly: true });
    for (const node of store.allSummaries()) {
      const source = store.messagesByIds(store.coveredMessageIds(node.id));
      assert.deepEqual(marksIn(node.text), marksIn(source.map((row) => row.text).join(" ")));
    }
    assert.equal(store.allSummaries().length > 0, failFrom > 1, "what is paid for is kept");
    store.close();

    // The model answers again. The text of Pi stays in front, also over a part that we
    // have summaries of, or what only Pi has told would be gone.
    model.failFrom = Number.POSITIVE_INFINITY;
    const own = `Pi: ${marksIn(JSON.stringify(entries.slice(0, 24))).join(" ")}`;
    const later = [...entries, compaction(own, "e25"), ...range(26, 32)];
    const summary = await compact(later, "e32", own);
    assert.ok(summary?.startsWith(own));
    const all = range(1, 31).map((entry) => marksIn(JSON.stringify(entry))[0]!);
    assert.deepEqual(marksIn(summary ?? "").toSorted(), all.toSorted());
  });
}

/** A store as 0.3.2 has written it: the same engine, before it could refuse cuts. */
async function writeCuts(path: string, entries: Entry[]): Promise<void> {
  const store = new LcmStore(path);
  let asked = 0;
  await runCompaction(
    store,
    {
      span: entries.map((entry) => ({
        entryId: entry.id,
        role: "user" as const,
        text: (entry["message"] as { content: string }).content,
      })),
    },
    async (_prompt, text) => {
      if ((asked += 1) >= 6) throw new Error("429 too many requests");
      return `ours: ${marksIn(text).join(" ")}`;
    },
  );
  store.close();
}

test("cuts: a session that has some says so once, and heal repairs them", async () => {
  const { compact, start, lcm, told, path, model } = pi();
  const entries = range(1, 25);
  await writeCuts(path, entries.slice(0, 24));
  await start(entries);
  const about = () => told.filter((text) => text.includes("only cut text"));
  assert.equal(about().length, 1);
  // The merged ones over them are cut as well.
  assert.match(about()[0]!, /summary of 24 messages .*`\/lcm heal --apply`/);
  await start(entries);
  assert.equal(about().length, 1, "not at every start");
  await lcm(entries, "status");
  assert.equal(about().length, 2, "but whenever somebody asks");

  // Before anybody pays, it says how much that is about.
  await lcm(entries, "heal");
  const [, promised] = /about (\d+) request\(s\)/.exec(told.at(-1)!)!;
  const before = model.asked.length;
  for (let run = 0; run < 4; run += 1) await lcm(entries, "heal --apply");
  const paid = model.asked.length - before;
  assert.ok(Math.abs(paid - Number(promised)) <= 2, `${promised} promised, ${paid} paid`);
  assert.ok(told.some((text) => /repaired [1-9].* after the next compaction/.test(text)));
  told.length = 0;
  await lcm(entries, "status");
  assert.deepEqual(about(), []);
  const db = new DatabaseSync(path, { readOnly: true });
  const cut = db.prepare("SELECT count(*) AS n FROM summaries WHERE text LIKE '%[…truncated…]%'");
  assert.equal(cut.get()?.["n"], 0);
  db.close();
  // The next compaction hands over the repaired ones.
  const summary = await compact(entries, "e25");
  const all = entries.slice(0, 24).map((entry) => marksIn(JSON.stringify(entry))[0]!);
  assert.deepEqual(marksIn(summary ?? "").toSorted(), all.toSorted());
});

// Between two paragraphs, and as OpenCode wraps it.
for (const behind of ["\n\n", "\n</summary>\n\n"]) {
  test(`cuts: the next compaction takes repaired summaries along (${JSON.stringify(behind)})`, async () => {
    const { compact, start, lcm, path } = pi();
    const entries = range(1, 25);
    await writeCuts(path, entries.slice(0, 24));
    await start(entries);
    // What an older version has put into the conversation, with somebody else's words around.
    const reader = new LcmStore(path, { queryOnly: true });
    const cut = renderFrontier(reader.frontier("e1", "e24"));
    reader.close();
    assert.ok(cut.includes("[lcm:truncated]"));
    const old = `Before.\n\n${cut}${behind}What was kept […truncated…]\n\n${"z".repeat(409)}\n\n<m99>`;
    // The messages from before it are not in this session, so its text is all there is.
    const branch = [{ ...compaction(old, "e25"), fromHook: true }, ...range(25, 32)];
    const unrepaired = await compact(branch, "e32", old);
    assert.ok(unrepaired?.startsWith(old), "a cut that nobody has repaired stays");

    for (let run = 0; run < 4; run += 1) await lcm(entries, "heal --apply");
    const summary = (await compact(branch, "e32", old)) ?? "";
    assert.ok(summary.startsWith("Before.\n\n[lcm:summary #"));
    assert.ok(
      summary.includes(`${behind}What was kept […truncated…]\n\n${"z".repeat(409)}\n\n<m99>`),
    );
    assert.ok(!summary.includes("[lcm:truncated]"));
    const all = range(1, 31).map((entry) => marksIn(JSON.stringify(entry))[0]!);
    assert.deepEqual(marksIn(summary).toSorted(), [...all, "<m99>"].toSorted());
  });
}
