/** Many compactions in one session, on a branch as Pi writes it. Since 0.86 the first
 * message there is the system message, which has no text and is not stored. Pi drops the
 * messages for the summary, so each one has a mark that has to be in the last text. */

import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { DatabaseSync } from "node:sqlite";

import { LcmStore } from "lossless-core";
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
const tokensOf = (text: string): number => Math.ceil(text.length / 4);
/** What a session file of Pi 1.12 begins with. */
const HEAD: Entry[] = [
  { id: "model", type: "model_change", provider: "test", modelId: "test-model" },
  { id: "level", type: "thinking_level_change", thinkingLevel: "off" },
  {
    id: "system",
    type: "message",
    message: { role: "system", content: "", sections: { preamble: "You help." }, toolsAdded: [] },
  },
];

let sessions = 0;
function longSession(head: readonly Entry[] = HEAD) {
  const handlers = new Map<string, Handler>();
  mod({
    on: (name: string, handler: Handler) => void handlers.set(name, handler),
    registerTool: () => {},
    registerCommand: () => {},
  } as never);
  const file = testHomePath(`long-${(sessions += 1)}.jsonl`);
  const hash = createHash("sha256").update(file).digest("hex").slice(0, 16);
  const path = testHomePath(".pi", "agent", "lcm", `${hash}.db`);
  const entries: Entry[] = [...head];
  /** What stays in the session file after `/tree`, but is on no branch any more. */
  const left: Entry[] = [];
  const told: string[] = [];
  const model = { isDown: false, asked: 0 };
  const ctx = {
    hasUI: true,
    ui: { notify: (text: string) => told.push(text), setWidget: () => {} },
    model: { provider: "test", id: "test-model" },
    getContextUsage: () => ({ tokens: 1, contextWindow: 200_000 }),
    sessionManager: {
      getSessionId: () => "long",
      getSessionFile: () => file,
      getEntries: () => [...entries, ...left],
      getLeafId: () => entries.at(-1)?.id ?? null,
      getBranch: () => entries,
      buildContextEntries: () => entries,
      buildSessionProjection: () => ({ entries: [] }),
    },
    modelRegistry: {
      find: () => ({ provider: "test", id: "test-model" }),
      complete: async (...args: unknown[]) => {
        model.asked += 1;
        assert.ok(!JSON.stringify(args).includes("[lcm:summary #"), "asked about our own text");
        if (model.isDown) throw new Error("429 too many requests");
        const text = `ours: ${marksIn(JSON.stringify(args)).join(" ")} ${"word ".repeat(120)}`;
        return { content: [{ type: "text", text }], stopReason: "stop" };
      },
    },
  };
  let said = 0;
  const say = (count: number): void => {
    for (let i = 0; i < count; i += 1) {
      said += 1;
      const content = `${"word ".repeat(500)}<m${said}> ${"word ".repeat(500)}`;
      const role = said % 2 ? "user" : "assistant";
      entries.push({ id: `e${said}`, type: "message", message: { role, content } });
    }
  };
  /** As Pi does it: keeps the last two messages, and writes `own` when we give nothing. */
  const compact = async (own: (dropped: string[]) => string) => {
    await handlers.get("turn_end")!({}, ctx);
    const last = entries.findLast((entry) => entry.type === "compaction");
    const firstKeptEntryId = `e${said - 1}`;
    const before = model.asked;
    const preparation = {
      messagesToSummarize: [],
      turnPrefixMessages: [],
      firstKeptEntryId,
      tokensBefore: 80_000,
      previousSummary: last?.["summary"],
    };
    const result = (await handlers.get("session_before_compact")!(
      { branchEntries: [...entries], preparation },
      ctx,
    )) as { compaction?: { summary: string } } | undefined;
    const ours = result?.compaction?.summary;
    const dropped = Array.from({ length: said - 2 }, (_, i) => `<m${i + 1}>`);
    const summary = ours ?? own(dropped);
    entries.push({
      id: `c${entries.length}`,
      type: "compaction",
      summary,
      firstKeptEntryId,
      tokensBefore: 80_000,
      ...(ours === undefined ? {} : { fromHook: true }),
    });
    const missing = dropped.filter((mark) => !marksIn(summary).includes(mark));
    return { isOurs: ours !== undefined, summary, missing, asked: model.asked - before };
  };
  const start = () => handlers.get("session_start")!({}, ctx);
  return { path, entries, left, told, model, say, start, compact };
}
/** Pi's own summary of everything so far, as long as Pi allows. */
const piText = (tokens: number) => (dropped: string[]) =>
  `Pi: ${dropped.join(" ")} ${"text ".repeat(Math.ceil((tokens * 4) / 5))}`;

test("long session: thirty compactions lose nothing, and the text does not grow", async () => {
  const { say, start, compact } = longSession();
  await start();
  for (let round = 1; round <= 30; round += 1) {
    say(8);
    const { isOurs, summary, missing, asked } = await compact(piText(1_000));
    assert.ok(isOurs, `round ${round}`);
    assert.deepEqual(missing, [], `round ${round}`);
    assert.ok(tokensOf(summary) <= 3_000, `round ${round}: ${tokensOf(summary)} tokens`);
    assert.ok(asked <= 14, `round ${round}: ${asked} requests`);
  }
});

for (const tokens of [1_000, 3_000, 7_500, 13_000]) {
  for (const down of [1, 5, 11]) {
    test(`long session: a summary of Pi with ${tokens} tokens after round ${down} gives way to ours`, async () => {
      const { say, start, compact, model, told } = longSession();
      await start();
      for (let round = 1; round <= 12; round += 1) {
        say(8);
        model.isDown = round === down;
        const { isOurs, summary, missing } = await compact(piText(tokens));
        assert.equal(isOurs, round !== down, `round ${round}`);
        assert.deepEqual(missing, [], `round ${round}`);
        assert.ok(!summary.includes("truncated"), `round ${round}`);
        if (round > down) {
          assert.ok(!summary.includes("Pi: "), `round ${round}`);
          assert.ok(tokensOf(summary) <= 3_000, `round ${round}: ${tokensOf(summary)} tokens`);
        }
      }
      assert.equal(told.filter((text) => text.includes("Pi writes its own")).length, 1);
    });
  }
}

test("long session: what an older version has lost comes back at the next compaction", async () => {
  const { say, start, compact, entries } = longSession();
  await start();
  for (let round = 1; round <= 6; round += 1) {
    say(8);
    await compact(piText(1_000));
  }
  const last = entries.findLast((entry) => entry.type === "compaction")!;
  last["summary"] = `ours: <m1>\n[lcm:truncated from 9999 tokens]\n<m46>`;
  say(8);
  const { summary, missing } = await compact(piText(1_000));
  assert.deepEqual(missing, []);
  assert.ok(!summary.includes("truncated"));
});

test("long session: a cut from an older version costs no other message", async () => {
  const { say, start, compact, entries, model, path } = longSession();
  await start();
  for (let round = 1; round <= 3; round += 1) {
    say(8);
    await compact(piText(1_000));
  }
  const db = new DatabaseSync(path);
  const set = db.prepare("UPDATE summaries SET text = ?, quality = ? WHERE id = ?");
  const whole = db.prepare("SELECT id, text FROM summaries ORDER BY id LIMIT 1").get()!;
  const text = String(whole["text"]);
  const lost = marksIn(text);
  // The nodes over it were made without what it lacks.
  for (const { id, text } of db.prepare("SELECT id, text FROM summaries").all()) {
    const left = lost.reduce((rest, mark) => rest.replaceAll(mark, ""), String(text));
    set.run(id === whole["id"] ? `[lcm:truncated]\n${left}` : left, "mechanical", Number(id));
  }
  const last = entries.findLast((entry) => entry.type === "compaction")!;
  last["summary"] = "ours: cut in the middle";
  // Pi writes its own from that one, and knows of nothing else.
  say(8);
  model.isDown = true;
  await compact(() => `Pi: from what it saw ${"text ".repeat(800)}`);
  model.isDown = false;
  for (let round = 5; round <= 7; round += 1) {
    say(8);
    const { isOurs, missing } = await compact(piText(1_000));
    assert.ok(isOurs, `round ${round}`);
    assert.deepEqual(missing.toSorted(), lost.toSorted(), `round ${round}: only what was cut`);
  }
  // As heal leaves them behind.
  for (const { id, text: left } of db.prepare("SELECT id, text FROM summaries").all()) {
    const repaired = `${String(left).replace("[lcm:truncated]\n", "")} ${lost.join(" ")}`;
    set.run(repaired, "clean", Number(id));
  }
  db.close();
  say(8);
  const { summary, missing } = await compact(piText(1_000));
  assert.deepEqual(missing, []);
  assert.ok(!summary.includes("Pi: "));
});

test("long session: Pi's text stays whole in front while we have no summaries for it", async () => {
  // Much more than one pass takes on was said and compacted before the install.
  const { say, start, compact, entries } = longSession();
  say(120);
  const own = piText(6_000)(Array.from({ length: 118 }, (_, i) => `<m${i + 1}>`));
  entries.push({ id: "own", type: "compaction", summary: own, firstKeptEntryId: "e119" });
  await start();
  const sizes: number[] = [];
  let isGone = false;
  for (let round = 1; round <= 12; round += 1) {
    say(4);
    const { isOurs, summary, missing, asked } = await compact(piText(1_000));
    assert.ok(isOurs, `round ${round}`);
    assert.deepEqual(missing, [], `round ${round}`);
    assert.ok(asked <= 30, `round ${round}: ${asked} requests`);
    isGone ||= !summary.includes("Pi: ");
    assert.equal(summary.startsWith(own), !isGone, `round ${round}`);
    sizes.push(tokensOf(summary));
  }
  assert.ok(isGone, "ours take its place in the end");
  assert.ok(Math.max(...sizes) <= tokensOf(own) + 3_000, sizes.join(" "));
});

test("long session: a summary of messages that the session does not have stays", async () => {
  const { say, start, compact, entries } = longSession([
    ...HEAD,
    { id: "old", type: "compaction", summary: "Pi: <m900> ", firstKeptEntryId: "gone" },
  ]);
  await start();
  for (let round = 1; round <= 5; round += 1) {
    say(8);
    const { summary, missing } = await compact(piText(1_000));
    assert.ok(summary.includes("<m900>"), `round ${round}`);
    assert.deepEqual(missing, [], `round ${round}`);
    assert.ok(tokensOf(summary) <= 3_500, `round ${round}: ${tokensOf(summary)} tokens`);
  }
  assert.ok(entries.length > 40);
});

test("long session: a summary of ours is made of whole nodes only", async () => {
  const { say, start, compact, model, path } = longSession();
  await start();
  for (let round = 1; round <= 6; round += 1) {
    say(8);
    model.isDown = round % 2 === 0;
    assert.deepEqual((await compact(piText(3_000))).missing, [], `round ${round}`);
  }
  const store = new LcmStore(path, { queryOnly: true });
  const nodes = store.allSummaries();
  store.close();
  assert.ok(nodes.length > 0);
  assert.ok(nodes.every((node) => node.quality !== "mechanical"));
});

test("long session: after /tree, no text of a compaction that was left comes back", async () => {
  const { say, start, compact, entries, left, path } = longSession();
  await start();
  say(8);
  await compact(piText(1_000));
  const at = entries.length;
  say(8);
  await compact(piText(1_000));
  // Back to before the last eight messages.
  left.push(...entries.splice(at));
  const store = new LcmStore(path);
  store.setRemoved(
    left.filter((entry) => entry.type === "message").map((entry) => entry.id),
    1,
  );
  store.close();
  const gone = left.flatMap((entry) => marksIn(JSON.stringify(entry["message"] ?? "")));
  assert.equal(gone.length, 8);
  for (let round = 1; round <= 3; round += 1) {
    say(8);
    const { summary } = await compact(piText(1_000));
    assert.deepEqual(
      marksIn(summary).filter((mark) => gone.includes(mark)),
      [],
      `round ${round}`,
    );
  }
});
