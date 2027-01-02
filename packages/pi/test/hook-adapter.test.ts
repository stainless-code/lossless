import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { basename } from "node:path";
import { DatabaseSync } from "node:sqlite";

import {
  buildSessionProjection,
  sessionEntryToContextMessages,
} from "@earendil-works/pi-coding-agent";
import { CHARS_PER_TOKEN } from "lossless-core";
import { contextChars } from "lossless-core";
import { LcmStore } from "lossless-core";
import { metricsPath } from "lossless-core";
import { test, vi } from "vite-plus/test";

import { leaveCrashedRun } from "../../core/test/support/run-holder.ts";
import { removeTestPath, testHomePath } from "../../core/test/support/temp-home.ts";
import mod from "../src/index.ts";
import { LCM_SUBCOMMANDS } from "../src/ui/command.ts";
import { writeLcmConfig } from "../src/ui/config-io.ts";

/** Every path here resolves through the temp home at call time, never at import
 * time, so a run without test/setup.ts fails on the first test instead of
 * writing under the real HOME. */

type AgentMessages = ReturnType<typeof sessionEntryToContextMessages>;

let sessionSeq = 0;
/** One session file per test case: a shared name leaks one test's store into the next, and only when both run. */
function uniqueSessionFile(): string {
  sessionSeq += 1;
  return testHomePath(`adapter-${sessionSeq}.jsonl`);
}

function lcmDbPath(sessionFile: string): string {
  const h = createHash("sha256").update(sessionFile).digest("hex").slice(0, 16);
  return testHomePath(".pi", "agent", "lcm", `${h}.db`);
}

function removeWrittenConfig(): void {
  removeTestPath(".pi", "agent", "lcm.json");
  removeTestPath(".pi", "agent", "lcm.json.bak");
}

interface FakePi {
  pi: unknown;
  handlers: Map<string, (event: never, ctx: never) => Promise<unknown>>;
  tools: Array<{ name: string }>;
  commands: Map<
    string,
    { description: string; handler: (args: string | undefined, ctx: unknown) => Promise<unknown> }
  >;
}

function makeFakePi(): FakePi {
  const handlers = new Map<string, (event: never, ctx: never) => Promise<unknown>>();
  const tools: Array<{ name: string }> = [];
  const commands = new Map<
    string,
    { description: string; handler: (args: string | undefined, ctx: unknown) => Promise<unknown> }
  >();
  const pi = {
    on: (name: string, handler: never) => {
      handlers.set(name, handler);
    },
    registerTool: (tool: { name: string }) => {
      tools.push(tool);
    },
    registerCommand: (name: string, def: { description: string; handler: never }) => {
      commands.set(name, def);
    },
  };
  return { pi: pi as never, handlers, tools, commands };
}

interface FakeEntry {
  id: string;
  type: string;
  message?: { role?: string; content?: unknown; [extra: string]: unknown };
  [extra: string]: unknown;
}

function msgEntry(id: string, role: string, content: unknown): FakeEntry {
  return { id, type: "message", message: { role, content } };
}

/** The session-manager surface the extension reads. A fixture without parentId
 * is a linear session, so its path is the whole list; a fixture that declares
 * parents gets the SDK's own walk, which is what a real /tree navigation makes. */
function sessionManagerOf(entries: FakeEntry[], sessionFile: string | null = null) {
  const byId = new Map(entries.map((e) => [e.id, e]));
  const linked = entries.some((e) => typeof e.parentId === "string");
  return {
    getSessionId: () => "pi-test-session",
    getSessionFile: () => sessionFile ?? undefined,
    getEntries: () => entries,
    getLeafId: () => entries[entries.length - 1]?.id ?? null,
    getBranch: (fromId?: string) => {
      if (!linked) return entries;
      const path: FakeEntry[] = [];
      let current = byId.get(fromId ?? entries[entries.length - 1]?.id ?? "");
      while (current) {
        path.push(current);
        const parent: unknown = current.parentId;
        current = typeof parent === "string" ? byId.get(parent) : undefined;
      }
      return path.reverse();
    },
    buildContextEntries: () => entries,
    buildSessionProjection: () => ({
      entries: entries.map((sourceEntry) => ({
        sourceEntry,
        messages: sessionEntryToContextMessages(sourceEntry as never),
      })),
    }),
  };
}

function makeStartCtx(entries: FakeEntry[], sessionFile: string | null) {
  return {
    hasUI: false,
    sessionManager: sessionManagerOf(entries, sessionFile),
    model: { provider: "test", id: "test-model" },
  };
}

async function startSession(
  handlers: FakePi["handlers"],
  entries: FakeEntry[],
  sessionFile: string,
) {
  await handlers.get("session_start")!({} as never, makeStartCtx(entries, sessionFile) as never);
}

test("adapter: a message keeps the date it was written, also in a store from before", async () => {
  const fake = makeFakePi();
  mod(fake.pi as never);
  const sessionFile = uniqueSessionFile();
  const written = Date.UTC(2025, 4, 6, 7, 8, 9);
  const entries = ["e1", "e2"].map((id) => ({
    ...msgEntry(id, "user", `walrus ${id}`),
    timestamp: new Date(written).toISOString(),
  }));
  // An older version stored the first one with the time of the install.
  const store = new LcmStore(lcmDbPath(sessionFile));
  store.insertMessage({
    entryId: "e1",
    role: "user",
    text: "walrus e1",
    tokens: 2,
    timestamp: Date.now(),
  });
  await startSession(fake.handlers, entries, sessionFile);
  assert.deepEqual(
    store.allMessages().map((m) => m.timestamp),
    [written, written],
  );
  const later = { ...entries[1]!, id: "e3", timestamp: new Date(written + 5_000).toISOString() };
  await fake.handlers.get("turn_end")!(
    {} as never,
    makeStartCtx([...entries, later], sessionFile) as never,
  );
  assert.equal(store.messageByEntryId("e3")?.timestamp, written + 5_000);
  const inMay = { dateStart: written - 1, dateEnd: written + 1 };
  assert.equal(store.grep("walrus", inMay).length, 2);
  store.close();
});

test("adapter: registration wires the three recall tools and the /lcm command", () => {
  const fake = makeFakePi();
  mod(fake.pi as never);
  const names = fake.tools.map((t) => t.name).sort();
  assert.deepEqual(names, ["lcm_describe", "lcm_expand_query", "lcm_grep"]);
  assert.ok(fake.commands.has("lcm"), "/lcm command should be registered");
  const pkg = JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8")) as {
    description: string;
  };
  const mentioned = [...new Set(pkg.description.match(/lcm_[a-z_]+/g) ?? [])].sort();
  assert.deepEqual(mentioned, names, "the description names exactly the registered tools");
  assert.equal(
    fake.commands.get("lcm")!.description,
    `LCM ${LCM_SUBCOMMANDS.join(" | ")}`,
    "the description is built from the subcommand list the handler answers",
  );
});

test("adapter: session_start creates the store and backfills pre-existing entries", async () => {
  const fake = makeFakePi();
  mod(fake.pi as never);
  const sessionFile = uniqueSessionFile();
  const entries = [
    msgEntry("e1", "user", "hello from the past"),
    msgEntry("e2", "assistant", "acknowledged"),
  ];
  await startSession(fake.handlers, entries, sessionFile);

  const dbPath = lcmDbPath(sessionFile);
  assert.ok(existsSync(dbPath), "store file created under redirected HOME");
  const reader = new LcmStore(dbPath);
  assert.equal(reader.stats().messages, 2, "backfill ingested both entries");
  reader.close();
});

test("adapter: a late install that stops halfway goes on with the next turn", async () => {
  const fake = makeFakePi();
  mod(fake.pi as never);
  const sessionFile = uniqueSessionFile();
  const entries = Array.from({ length: 1_200 }, (_, index) =>
    msgEntry(`e${index}`, index % 2 === 0 ? "user" : "assistant", `old ${index}`),
  );
  new LcmStore(lcmDbPath(sessionFile)).close();
  const db = new DatabaseSync(lcmDbPath(sessionFile));
  db.exec(`CREATE TRIGGER full BEFORE INSERT ON messages WHEN new.entry_id = 'e700'
             BEGIN SELECT RAISE(ABORT, 'no room'); END`);
  await assert.rejects(startSession(fake.handlers, entries, sessionFile), /no room/);
  const stored = () =>
    db
      .prepare("SELECT entry_id FROM messages ORDER BY id")
      .all()
      .map((row) => row["entry_id"]);
  assert.equal(stored().length, 700, "the messages before it are kept");
  db.exec("DROP TRIGGER full");
  await fake.handlers.get("turn_end")!({} as never, makeStartCtx(entries, sessionFile) as never);
  assert.deepEqual(
    stored(),
    entries.map((entry) => entry.id),
  );
  db.close();
});

test("adapter: a refused file link holds up no message, and is told once", async () => {
  const fake = makeFakePi();
  mod(fake.pi as never);
  const sessionFile = uniqueSessionFile();
  const read = (id: string): FakeEntry[] => [
    {
      id: `${id}c`,
      type: "message",
      message: {
        role: "assistant",
        content: [{ type: "toolCall", id, name: "read", arguments: { path: `/${id}.txt` } }],
      },
    },
    {
      id: `${id}r`,
      type: "message",
      message: {
        role: "toolResult",
        toolCallId: id,
        toolName: "read",
        isError: false,
        content: [{ type: "text", text: `${id} `.repeat(20_000) }],
      },
    },
  ];
  const entries = [msgEntry("e1", "user", "read them"), ...read("a"), ...read("b")];
  new LcmStore(lcmDbPath(sessionFile)).close();
  const db = new DatabaseSync(lcmDbPath(sessionFile));
  db.exec(`CREATE TRIGGER damaged BEFORE INSERT ON message_files
             BEGIN SELECT RAISE(ABORT, 'malformed'); END`);
  const told: string[] = [];
  const ctx = (all: FakeEntry[]) => ({
    ...makeStartCtx(all, sessionFile),
    hasUI: true,
    ui: { notify: (text: string) => told.push(text), setWidget: () => {} },
  });
  await fake.handlers.get("session_start")!({} as never, ctx(entries) as never);
  const more = [...entries, ...read("c"), msgEntry("e2", "user", "thanks")];
  await fake.handlers.get("turn_end")!({} as never, ctx(more) as never);
  assert.deepEqual(
    db
      .prepare("SELECT entry_id FROM messages ORDER BY id")
      .all()
      .map((row) => row["entry_id"]),
    more.map((entry) => entry.id),
  );
  const damage = told.filter((text) => text.includes("malformed"));
  assert.equal(damage.length, 1);
  assert.match(damage[0]!, /messages of this session are stored/);
  db.close();
});

test("adapter: session_start collects exactly the entry kinds Pi puts in context", async () => {
  const fake = makeFakePi();
  mod(fake.pi as never);
  const sessionFile = uniqueSessionFile();
  const entries: FakeEntry[] = [
    msgEntry("e1", "user", "hello"),
    {
      id: "e2",
      type: "custom_message",
      customType: "x",
      content: "injected by ext",
      display: false,
    },
    { id: "e3", type: "branch_summary", fromId: "e1", summary: "branch summary text" },
    {
      id: "e4",
      type: "compaction",
      summary: "compaction summary text",
      firstKeptEntryId: "e1",
      tokensBefore: 10,
    },
    { id: "e5", type: "custom", customType: "x", data: "extension-private, never in context" },
    { id: "e6", type: "custom", customType: "x", content: "legacy shape, never in context" },
    { id: "e7", type: "model_change", provider: "p", modelId: "m" },
  ];
  await startSession(fake.handlers, entries, sessionFile);

  const reader = new LcmStore(lcmDbPath(sessionFile));
  assert.equal(reader.stats().messages, 4);
  assert.deepEqual(
    reader.messagesInSpan("e1", "e4").map((m) => [m.entryId, m.role]),
    [
      ["e1", "user"],
      ["e2", "custom"],
      ["e3", "custom"],
      ["e4", "custom"],
    ],
  );
  assert.equal(reader.grep("injected").length, 1);
  assert.equal(reader.grep("compaction summary").length, 1);
  assert.equal(reader.grep("never").length, 0);
  assert.equal(reader.grep("legacy shape").length, 0);
  reader.close();
});

test("adapter: turn_end ingests only the delta (watermark semantics)", async () => {
  const fake = makeFakePi();
  mod(fake.pi as never);
  const sessionFile = uniqueSessionFile();
  const entries = [
    msgEntry("e1", "user", "first message"),
    msgEntry("e2", "assistant", "second message"),
  ];
  await startSession(fake.handlers, entries, sessionFile);

  const reader = new LcmStore(lcmDbPath(sessionFile));

  await fake.handlers.get("turn_end")!(
    {} as never,
    { hasUI: false, sessionManager: sessionManagerOf(entries) } as never,
  );
  assert.equal(reader.stats().messages, 2, "no delta → no new rows");

  entries.push(msgEntry("e3", "user", "third message, new"));
  await fake.handlers.get("turn_end")!(
    {} as never,
    { hasUI: false, sessionManager: sessionManagerOf(entries) } as never,
  );
  assert.equal(reader.stats().messages, 3, "only the delta row was added");
  reader.close();
});

test("adapter: turn_end collects only the new entries", async () => {
  const fake = makeFakePi();
  mod(fake.pi as never);
  const sessionFile = uniqueSessionFile();
  const reads = new Map<string, number>();
  const counting = (id: string, text: string): FakeEntry => ({
    id,
    type: "message",
    message: {
      role: "user",
      get content() {
        reads.set(id, (reads.get(id) ?? 0) + 1);
        return text;
      },
    },
  });
  const entries = [counting("e1", "one"), counting("e2", "two"), counting("e3", "three")];
  await startSession(fake.handlers, entries, sessionFile);
  // Reads per entry during one collect pass (Pi's projection reads content
  // once for its null check, entryToText once more); the invariant is that
  // this count never grows on later turns.
  const perPass = reads.get("e1")!;
  assert.deepEqual([...reads.values()], [perPass, perPass, perPass]);

  const turnEnd = () =>
    fake.handlers.get("turn_end")!(
      {} as never,
      { hasUI: false, sessionManager: sessionManagerOf(entries) } as never,
    );
  entries.push(counting("e4", "four"), { id: "x1", type: "model_change" });
  await turnEnd();

  const reader = new LcmStore(lcmDbPath(sessionFile));
  assert.equal(reader.stats().messages, 4, "all four messages in the store");
  const once = { e1: perPass, e2: perPass, e3: perPass, e4: perPass };
  assert.deepEqual(Object.fromEntries(reads), once, "old entries were not re-serialized on turn 2");
  await turnEnd();
  assert.deepEqual(Object.fromEntries(reads), once);
  assert.equal(reader.stats().messages, 4);
  reader.close();
});

test("adapter: turn_end falls back to a full rescan when the watermark id is gone", async () => {
  const fake = makeFakePi();
  mod(fake.pi as never);
  const sessionFile = uniqueSessionFile();
  const entries = [msgEntry("e1", "user", "one"), msgEntry("e2", "assistant", "two")];
  await startSession(fake.handlers, entries, sessionFile);

  const branch = [
    msgEntry("e1", "user", "one"),
    msgEntry("e5", "user", "five"),
    msgEntry("e6", "assistant", "six"),
  ];
  const mark = metricsMark();
  await fake.handlers.get("turn_end")!(
    {} as never,
    { hasUI: false, sessionManager: sessionManagerOf(branch) } as never,
  );
  const reader = new LcmStore(lcmDbPath(sessionFile));
  assert.equal(reader.stats().messages, 4, "e1 kept (idempotent), e5 + e6 added, e2 retained");
  assert.equal(reader.messagesInSpan("e5", "e6").length, 2);
  reader.close();
  const rescans = metricsSince(basename(lcmDbPath(sessionFile)), mark).filter(
    (m) => m.kind === "ingest-rescan",
  );
  assert.equal(rescans.length, 1, "the fallback rescan writes one metric row");
  assert.equal(rescans[0]!.watermark, "e2");
  assert.equal(rescans[0]!.entries, 3);
});

test("adapter: watermark rescan warns the UI once and stays silent on empty turns", async () => {
  const fake = makeFakePi();
  mod(fake.pi as never);
  const sessionFile = uniqueSessionFile();
  const tag = basename(lcmDbPath(sessionFile));
  const entries = [msgEntry("e1", "user", "one"), msgEntry("e2", "assistant", "two")];
  await startSession(fake.handlers, entries, sessionFile);

  const notified: Array<[string, string]> = [];
  const uiCtx = (list: FakeEntry[]) =>
    ({
      hasUI: true,
      ui: {
        notify: (message: string, level: string) => void notified.push([message, level]),
        setWidget: () => {},
      },
      sessionManager: sessionManagerOf(list),
    }) as never;

  const branch = [msgEntry("e1", "user", "one"), msgEntry("e5", "user", "five")];
  const mark = metricsMark();
  await fake.handlers.get("turn_end")!({} as never, uiCtx(branch));
  assert.equal(notified.length, 1, "one warning for the rescan");
  assert.match(notified[0]![0], /watermark e2 not found/);
  assert.equal(notified[0]![1], "warning");
  const rescans = metricsSince(tag, mark).filter((m) => m.kind === "ingest-rescan");
  assert.equal(rescans.length, 1, "one metric row for the rescan");
  assert.equal(rescans[0]!.watermark, "e2");
  assert.equal(rescans[0]!.entries, 2);

  notified.length = 0;
  const quiet = [msgEntry("w1", "assistant", "   ")];
  const mark2 = metricsMark();
  await fake.handlers.get("turn_end")!({} as never, uiCtx(quiet));
  assert.equal(notified.length, 0, "whitespace alone warns nothing");
  assert.deepEqual(
    metricsSince(tag, mark2).filter((m) => m.kind === "ingest-rescan"),
    [],
    "whitespace alone writes no rescan row",
  );
  const reader = new LcmStore(lcmDbPath(sessionFile));
  assert.equal(reader.stats().messages, 3, "e1, e2, e5 stored; whitespace added nothing");
  reader.close();
});

test("adapter: context hook returns undefined below the swap threshold", async () => {
  const fake = makeFakePi();
  mod(fake.pi as never);
  const sessionFile = uniqueSessionFile();
  const entries = [
    msgEntry("e1", "user", "small talk"),
    msgEntry("e2", "assistant", "small reply"),
  ];
  await startSession(fake.handlers, entries, sessionFile);

  const ctx = {
    hasUI: false,
    sessionManager: sessionManagerOf(entries, sessionFile),
    getContextUsage: () => ({ tokens: 2000, contextWindow: 200_000 }),
    model: { provider: "test", id: "test-model" },
  };
  const res = await fake.handlers.get("context")!({ messages: [] } as never, ctx as never);
  assert.equal(res, undefined, "occupancy 1% of 200k window is quiet: no intervention");

  const tag = basename(lcmDbPath(sessionFile));
  const decisions = readFileSync(metricsPath(), "utf8")
    .trim()
    .split("\n")
    .map((l) => JSON.parse(l) as Record<string, unknown>)
    .filter((m) => m.session === tag && m.kind === "context-decision");
  assert.equal(decisions.length, 1);
  const { ts, session, ...fields } = decisions[0]!;
  assert.equal(typeof ts, "number");
  assert.equal(session, tag);
  assert.deepEqual(fields, {
    event: "lcm",
    kind: "context-decision",
    action: "quiet",
    occupancy: 0.01,
    tokens: 2000,
    window: 200_000,
    soft: 0.7,
    commit: 0.85,
    committed: false,
  });
});

test("adapter: context hook cut aligns to entry ids across bash and duplicate-text rows", async () => {
  const fake = makeFakePi();
  mod(fake.pi as never);
  const sessionFile = uniqueSessionFile();
  const entries: FakeEntry[] = [
    msgEntry("e1", "user", "same text"),
    {
      id: "e2",
      type: "message",
      message: { role: "bashExecution", command: "ls", output: "file.txt", timestamp: 1 },
    },
    msgEntry("e3", "assistant", "reply one"),
    msgEntry("e4", "user", "x".repeat(81_000)),
    msgEntry("e5", "assistant", "same text"),
  ];
  await startSession(fake.handlers, entries, sessionFile);
  const writer = new LcmStore(lcmDbPath(sessionFile));
  const summaryId = writer.insertSummary({
    kind: "leaf",
    text: "summary of e1..e3",
    tokens: 5,
    depth: 0,
    firstEntryId: "e1",
    lastEntryId: "e3",
    messageIds: writer.messagesInSpan("e1", "e3").map((m) => m.id),
  }).id;
  writer.close();

  const messages = entries.flatMap((e) => sessionEntryToContextMessages(e as never));
  assert.equal(messages.length, 5);
  const ctx = {
    hasUI: false,
    sessionManager: sessionManagerOf(entries, sessionFile),
    getContextUsage: () => ({ tokens: 160_000, contextWindow: 200_000 }),
    model: { provider: "test", id: "test-model" },
  };
  const res = (await fake.handlers.get("context")!({ messages } as never, ctx as never)) as
    | { messages: Array<{ role: string; content?: unknown }> }
    | undefined;
  assert.ok(res, "occupancy 80% applies the swap");
  assert.equal(res.messages.length, 3);
  assert.match(String(res.messages[0]!.content), /summary of e1\.\.e3/);
  assert.deepEqual(res.messages.slice(1), messages.slice(3));

  const tag = basename(lcmDbPath(sessionFile));
  const swaps = () =>
    readFileSync(metricsPath(), "utf8")
      .trim()
      .split("\n")
      .map((l) => JSON.parse(l) as Record<string, unknown>)
      .filter((m) => m.session === tag && m.kind === "swap-applied");
  assert.equal(swaps().length, 1);
  assert.equal(swaps()[0]!.summaryId, summaryId);
  assert.equal(swaps()[0]!.cutCount, 3);
  assert.equal(swaps()[0]!.distinctBoundary, true, "the first application is the boundary");

  const grown = [...entries, msgEntry("e6", "user", "next question")];
  const grownMessages = grown.flatMap((e) => sessionEntryToContextMessages(e as never));
  const again = (await fake.handlers.get("context")!(
    { messages: grownMessages } as never,
    {
      ...ctx,
      sessionManager: sessionManagerOf(grown, sessionFile),
    } as never,
  )) as { messages: unknown[] } | undefined;
  assert.ok(again);
  assert.equal(again.messages.length, 4);
  assert.deepEqual(again.messages.slice(1), grownMessages.slice(3));
  assert.equal(swaps().length, 1);
  await endRequest(fake, { tokens: 175_000 });

  const reapply = (await fake.handlers.get("context")!(
    { messages: grownMessages } as never,
    {
      ...ctx,
      getContextUsage: () => ({ tokens: 175_000, contextWindow: 200_000 }),
      sessionManager: sessionManagerOf(grown, sessionFile),
    } as never,
  )) as { messages: unknown[] } | undefined;
  assert.ok(reapply);
  assert.equal(reapply.messages.length, 4);
  const rows = swaps();
  assert.equal(rows.length, 2);
  assert.equal(rows[1]!.cutCount, 3);
  assert.equal(rows[1]!.distinctBoundary, false, "the same cut re-applied is not new work");
});

test("adapter: two context observations calibrate the estimator against Pi's count", async () => {
  const fake = makeFakePi();
  mod(fake.pi as never);
  const sessionFile = uniqueSessionFile();
  const entries: FakeEntry[] = [
    msgEntry("e1", "user", "hello there"),
    msgEntry("e2", "assistant", "hi"),
  ];
  await startSession(fake.handlers, entries, sessionFile);
  const tag = basename(lcmDbPath(sessionFile));
  const mark = metricsMark();
  const messages = entries.flatMap((e) => sessionEntryToContextMessages(e as never));
  const chars = messages.reduce((n, m) => n + (JSON.stringify(m)?.length ?? 0), 0);
  const observe = (turns: number, reported: number) =>
    fake.handlers.get("context")!(
      { messages: Array.from({ length: turns }, () => messages).flat() } as never,
      {
        hasUI: false,
        sessionManager: sessionManagerOf(entries, sessionFile),
        getContextUsage: () => ({ tokens: reported, contextWindow: 1_000_000 }),
        model: { provider: "test", id: "test-model" },
      } as never,
    );
  await endRequest(fake, { tokens: 10_000 });
  await observe(1, 10_000);
  assert.deepEqual(
    metricsSince(tag, mark).filter((m) => m.kind === "estimate-calibrated"),
    [],
  );
  const step = Math.round(chars / 5);
  const implied = Math.round((chars / step) * 100) / 100;
  await observe(2, 10_000 + step);
  await observe(3, 10_000 + step * 2);
  await observe(4, 10_000 + step * 3);
  const rows = metricsSince(tag, mark).filter((m) => m.kind === "estimate-calibrated");
  assert.equal(rows.length, 3, "one row per observation after the baseline");
  assert.equal(rows[0]!.samples, 1);
  assert.equal(rows[0]!.charsPerToken, null, "one sample cannot support a ratio");
  assert.equal(rows[2]!.samples, 3);
  assert.equal(rows[2]!.charsPerToken, implied);
  const reader = new LcmStore(lcmDbPath(sessionFile));
  assert.deepEqual(reader.getModelState("test/test-model"), {
    charsPerToken: implied,
    samples: 3,
    contextWindow: null,
    windowSource: null,
  });
  reader.close();
});

test("adapter: an error that names the window stores it and re-centers the thresholds", async () => {
  const usage = { tokens: 150_000, contextWindow: 400_000 };
  const turn = async (correct: boolean): Promise<Record<string, unknown>> => {
    const fake = makeFakePi();
    mod(fake.pi as never);
    const sessionFile = uniqueSessionFile();
    const entries: FakeEntry[] = [
      msgEntry("e1", "user", "hello there"),
      msgEntry("e2", "assistant", "hi"),
    ];
    await startSession(fake.handlers, entries, sessionFile);
    const tag = basename(lcmDbPath(sessionFile));
    const mark = metricsMark();
    if (correct) {
      await fake.handlers.get("message_end")!(
        {
          message: {
            role: "assistant",
            stopReason: "error",
            errorMessage: "prompt is too long: 213462 tokens > 200000 maximum",
          },
        } as never,
        {} as never,
      );
    }
    await fake.handlers.get("context")!(
      { messages: entries.flatMap((e) => sessionEntryToContextMessages(e as never)) } as never,
      {
        hasUI: false,
        sessionManager: sessionManagerOf(entries, sessionFile),
        getContextUsage: () => usage,
        model: { provider: "test", id: "test-model" },
      } as never,
    );
    const decision = metricsSince(tag, mark).find((m) => m.kind === "context-decision");
    assert.ok(decision, "every turn records a decision");
    if (correct) {
      const corrected = metricsSince(tag, mark).find((m) => m.kind === "window-corrected");
      assert.ok(corrected, "the statement is recorded");
      assert.equal(corrected.window, 200_000);
      assert.equal(corrected.source, "provider-error");
      const reader = new LcmStore(lcmDbPath(sessionFile));
      assert.equal(reader.getModelState("test/test-model")?.contextWindow, 200_000);
      assert.equal(reader.getModelState("test/test-model")?.windowSource, "provider-error");
      reader.close();
    }
    return decision;
  };
  const believing = await turn(false);
  assert.equal(believing.occupancy, 0.375);
  assert.equal(believing.action, "quiet", "37% of the belief is below every line");
  assert.equal(believing.window, 400_000, "the row still names what Pi believes");
  const corrected = await turn(true);
  assert.equal(corrected.occupancy, 0.75, "occupancy is measured against the stated window");
  assert.equal(corrected.action, "consider-apply", "75% of the statement is over the swap line");
});

test("adapter: an overflow that names no window arms a floor for one turn", async () => {
  const fake = makeFakePi();
  mod(fake.pi as never);
  const sessionFile = uniqueSessionFile();
  const entries: FakeEntry[] = [
    msgEntry("e1", "user", "hello there"),
    msgEntry("e2", "assistant", "hi"),
  ];
  await startSession(fake.handlers, entries, sessionFile);
  const tag = basename(lcmDbPath(sessionFile));
  const mark = metricsMark();
  await fake.handlers.get("session_before_compact")!(
    { reason: "overflow", preparation: { tokensBefore: 120_000 }, branchEntries: entries } as never,
    {
      hasUI: false,
      sessionManager: sessionManagerOf(entries, sessionFile),
      model: { provider: "test", id: "test-model" },
    } as never,
  );
  const observe = async (tokens: number): Promise<Record<string, unknown>> => {
    const before = metricsMark();
    await fake.handlers.get("context")!(
      { messages: entries.flatMap((e) => sessionEntryToContextMessages(e as never)) } as never,
      {
        hasUI: false,
        sessionManager: sessionManagerOf(entries, sessionFile),
        getContextUsage: () => ({ tokens, contextWindow: 400_000 }),
        model: { provider: "test", id: "test-model" },
      } as never,
    );
    const decision = metricsSince(tag, before).find((m) => m.kind === "context-decision");
    assert.ok(decision);
    return decision;
  };
  const floor = await observe(100_000);
  assert.equal(
    floor.occupancy,
    Math.round((100_000 / 120_000) * 1000) / 1000,
    "floored at what was refused",
  );
  assert.equal(floor.action, "consider-apply");
  const after = await observe(100_000);
  assert.equal(after.occupancy, 0.25, "the floor is gone");
  assert.equal(after.action, "quiet");
  const rows = metricsSince(tag, mark);
  assert.equal(rows.filter((m) => m.kind === "window-floor").length, 1);
  assert.equal(rows.filter((m) => m.kind === "window-corrected").length, 0, "nothing was stated");
  const reader = new LcmStore(lcmDbPath(sessionFile));
  assert.equal(reader.getModelState("test/test-model")?.contextWindow ?? null, null);
  reader.close();
});

test("adapter: a calibrated floor ages more of the head than the constant would", async () => {
  writeLcmConfig({ keepRecentTokens: 250 });
  const run = async (charsPerToken: number | null): Promise<string> => {
    const fake = makeFakePi();
    mod(fake.pi as never);
    const sessionFile = uniqueSessionFile();
    const entries: FakeEntry[] = [];
    for (let i = 0; i < 4; i++) {
      entries.push(msgEntry(`e${i * 2}`, "user", `question ${i} ${"x".repeat(340)}`));
      entries.push(msgEntry(`e${i * 2 + 1}`, "assistant", `answer ${i} ${"y".repeat(350)}`));
    }
    if (charsPerToken !== null) {
      const writer = new LcmStore(lcmDbPath(sessionFile));
      writer.setModelState("test/test-model", { charsPerToken, samples: 4 });
      writer.close();
    }
    await startSession(fake.handlers, entries, sessionFile);
    const tag = basename(lcmDbPath(sessionFile));
    const mark = metricsMark();
    const messages = entries.flatMap((e) => sessionEntryToContextMessages(e as never));
    const hook = () =>
      fake.handlers.get("context")!(
        { messages } as never,
        {
          hasUI: false,
          sessionManager: sessionManagerOf(entries, sessionFile),
          getContextUsage: () => ({ tokens: 900_000, contextWindow: 1_000_000 }),
          model: { provider: "test", id: "test-model" },
          modelRegistry: {
            find: () => ({ provider: "test", id: "test-model" }),
            complete: async () => ({ content: [{ type: "text", text: "leaf text" }] }),
          },
        } as never,
      );
    await hook();
    await settle();
    const blocked = metricsSince(tag, mark).find((m) => m.kind === "swap-blocked");
    assert.equal(blocked?.reason, "summary-missing");
    const stored = metricsSince(tag, mark).find((m) => m.kind === "compaction-complete");
    assert.ok(stored, `no pass in ${JSON.stringify(metricsSince(tag, mark))}`);
    return String((stored.span as string[])[1]);
  };
  try {
    const constant = await run(null);
    assert.equal(constant, "e3", "the constant's floor ages two turns");
    const calibrated = await run(2);
    assert.equal(calibrated, "e5", "2 chars per token ages three");
  } finally {
    removeWrittenConfig();
  }
});

test("adapter: session_before_compact stores a redacted summary", async () => {
  const fake = makeFakePi();
  mod(fake.pi as never);
  const sessionFile = uniqueSessionFile();
  const secret = "aaaabbbbccccddddeeeeffff";
  const spanText = `user pasted API_KEY=${secret} into the terminal and asked for help debugging the build pipeline failure`;
  const branchEntries: FakeEntry[] = [
    msgEntry("e1", "user", spanText),
    {
      id: "e1b",
      type: "message",
      message: { role: "bashExecution", command: "ls", output: "file.txt", timestamp: 1 },
    },
    msgEntry("e1c", "user", "continue"),
    msgEntry("e2", "user", "continue"),
  ];
  await startSession(fake.handlers, branchEntries, sessionFile);

  const ctx = {
    hasUI: false,
    model: { provider: "test", id: "test-model" },
    sessionManager: sessionManagerOf(branchEntries, sessionFile),
    modelRegistry: {
      find: () => ({ provider: "test", id: "test-model" }),
      // Fake LLM leaks the secret back in ASSIGNMENT shape: redaction
      // is pattern-based best-effort, so it can only catch this shape.
      complete: async () => ({
        content: [{ type: "text", text: `short summary about API_KEY=${secret} setup` }],
        stopReason: "stop",
        usage: {
          input: 700,
          output: 40,
          cacheRead: 0,
          cacheWrite: 0,
          cost: { input: 0.004, output: 0.001, total: 0.005 },
        },
      }),
    },
  };
  const event = {
    branchEntries,
    preparation: {
      messagesToSummarize: [],
      turnPrefixMessages: [],
      firstKeptEntryId: "e2",
      tokensBefore: 5000,
    },
  };
  const res = (await fake.handlers.get("session_before_compact")!(event as never, ctx as never)) as
    | { compaction?: { summary?: string; firstKeptEntryId?: string } }
    | undefined;

  assert.ok(res?.compaction, "blocking compaction produced a payload");
  assert.equal(res!.compaction!.firstKeptEntryId, "e2");
  assert.ok(
    res!.compaction!.summary!.includes("[lcm:summary #1 depth 0 span e1..e1c]\n"),
    `summary carries the engine pointer: ${res!.compaction!.summary}`,
  );

  const reader = new LcmStore(lcmDbPath(sessionFile));
  const summaries = reader.allSummaries();
  assert.equal(summaries.length, 1, "one leaf summary stored");
  assert.equal(summaries[0]!.firstEntryId, "e1");
  assert.equal(summaries[0]!.lastEntryId, "e1c");
  assert.ok(
    !summaries[0]!.text.includes("aaaabbbbccccddddeeeeffff"),
    "stored summary is redacted even though the fake LLM leaked the secret",
  );
  const spanMsgs = reader.messagesInSpan("e1", "e1c");
  assert.deepEqual(
    spanMsgs.map((m) => [m.entryId, m.role]),
    [
      ["e1", "user"],
      ["e1b", "custom"],
      ["e1c", "user"],
    ],
  );
  assert.ok(
    spanMsgs[0]!.text.includes("aaaabbbbccccddddeeeeffff"),
    "stored span message is verbatim: the store keeps what the user pasted",
  );
  reader.close();

  const tag = basename(lcmDbPath(sessionFile));
  const spend = readFileSync(metricsPath(), "utf8")
    .trim()
    .split("\n")
    .map((l) => JSON.parse(l) as Record<string, unknown>)
    .filter((m) => m.session === tag && m.kind === "summarizer-usage");
  assert.equal(spend.length, 1, "one summarizer call, one spend row");
  assert.equal(spend[0]!.stage, "blocking");
  assert.equal(spend[0]!.outcome, "ok");
  assert.equal(spend[0]!.model, "test/test-model");
  assert.equal(spend[0]!.input, 700);
  assert.equal(spend[0]!.costTotal, 0.005);
});

test("adapter: session_before_compact hands a span with no stored rows to Pi, and says so", async () => {
  const fake = makeFakePi();
  mod(fake.pi as never);
  const sessionFile = uniqueSessionFile();
  const branchEntries: FakeEntry[] = [
    msgEntry("e1", "user", "   "),
    msgEntry("e2", "user", "kept"),
  ];
  await startSession(fake.handlers, branchEntries, sessionFile);

  let calls = 0;
  const ctx = {
    hasUI: false,
    sessionManager: { getEntries: () => branchEntries },
    model: { provider: "test", id: "test-model" },
    modelRegistry: {
      find: () => ({ provider: "test", id: "test-model" }),
      complete: async () => {
        calls += 1;
        return { content: [{ type: "text", text: "unused" }], stopReason: "stop" };
      },
    },
  };
  const event = {
    branchEntries,
    preparation: {
      messagesToSummarize: [],
      turnPrefixMessages: [],
      firstKeptEntryId: "e2",
      tokensBefore: 5000,
    },
  };
  const res = await fake.handlers.get("session_before_compact")!(event as never, ctx as never);
  assert.equal(res, undefined, "Pi default: no text of lcm's own to hand back");
  assert.equal(calls, 0, "a span with no stored rows never reaches a model");

  const tag = basename(lcmDbPath(sessionFile));
  const rows = readFileSync(metricsPath(), "utf8")
    .trim()
    .split("\n")
    .map((l) => JSON.parse(l) as Record<string, unknown>)
    .filter((m) => m.session === tag && m.kind === "compaction-noop");
  assert.equal(rows.length, 1, "the state is recorded once");
  assert.equal(rows[0]!.stage, "blocking");
  assert.equal(rows[0]!.reason, "no-entries");
  assert.equal(rows[0]!.ingested, 0);
  const errors = readFileSync(metricsPath(), "utf8")
    .trim()
    .split("\n")
    .map((l) => JSON.parse(l) as Record<string, unknown>)
    .filter((m) => m.session === tag && m.kind === "compaction-error");
  assert.deepEqual(errors, [], "a state is not a failure");
});

test("adapter: session_before_compact summarizes only the new span and returns the whole-branch frontier", async () => {
  const fake = makeFakePi();
  mod(fake.pi as never);
  const sessionFile = uniqueSessionFile();
  const branchEntries: FakeEntry[] = [
    msgEntry("e1", "user", "first question, long ago"),
    msgEntry("e2", "assistant", "kept by the first compaction"),
    {
      id: "c1",
      type: "compaction",
      summary: "pi's own first summary",
      firstKeptEntryId: "e2",
      tokensBefore: 100,
      timestamp: 1,
    },
    msgEntry("e3", "user", "second question"),
    msgEntry("e4", "assistant", "tail, kept this time"),
  ];
  await startSession(fake.handlers, branchEntries, sessionFile);
  const writer = new LcmStore(lcmDbPath(sessionFile));
  const oldLeaf = writer.insertSummary({
    kind: "leaf",
    text: "old leaf over e1",
    tokens: 4,
    depth: 0,
    firstEntryId: "e1",
    lastEntryId: "e1",
    messageIds: writer.messagesInSpan("e1", "e1").map((m) => m.id),
  }).id;
  writer.close();

  const summarized: string[] = [];
  const ctx = {
    hasUI: false,
    model: { provider: "test", id: "test-model" },
    sessionManager: sessionManagerOf(branchEntries, sessionFile),
    modelRegistry: {
      find: () => ({ provider: "test", id: "test-model" }),
      complete: async (_m: unknown, req: { messages: Array<{ content: unknown }> }) => {
        summarized.push(JSON.stringify(req.messages));
        return { content: [{ type: "text", text: "new leaf" }] };
      },
    },
  };
  const res = (await fake.handlers.get("session_before_compact")!(
    {
      branchEntries,
      preparation: {
        messagesToSummarize: [],
        turnPrefixMessages: [],
        firstKeptEntryId: "e4",
        previousSummary: "pi's own first summary",
        tokensBefore: 5000,
      },
    } as never,
    ctx as never,
  )) as { compaction?: { summary?: string } } | undefined;

  assert.equal(summarized.length, 1);
  assert.ok(summarized[0]!.includes("second question"), summarized[0]!);
  assert.ok(!summarized[0]!.includes("long ago"), summarized[0]!);
  const reader = new LcmStore(lcmDbPath(sessionFile));
  const nodes = reader.allSummaries();
  assert.deepEqual(
    nodes.map((n) => [n.id, n.firstEntryId, n.lastEntryId]),
    [
      [oldLeaf, "e1", "e1"],
      [oldLeaf + 1, "e2", "e3"],
    ],
  );
  reader.close();
  assert.equal(
    res?.compaction?.summary,
    `[lcm:summary #${oldLeaf} depth 0 span e1..e1]\nold leaf over e1\n\n` +
      `[lcm:summary #${oldLeaf + 1} depth 0 span e2..e3]\nnew leaf`,
  );
});

test("adapter: a compaction masks a key in Pi's own earlier summary", async () => {
  const fake = makeFakePi();
  mod(fake.pi as never);
  const branchEntries = [
    msgEntry("e1", "user", "a question"),
    msgEntry("e2", "assistant", "an answer"),
    msgEntry("e3", "user", "the next question"),
  ];
  const sessionFile = uniqueSessionFile();
  await startSession(fake.handlers, branchEntries, sessionFile);
  const ctx = {
    hasUI: false,
    model: { provider: "test", id: "test-model" },
    sessionManager: sessionManagerOf(branchEntries, sessionFile),
    modelRegistry: {
      find: () => ({ provider: "test", id: "test-model" }),
      complete: async () => ({ content: [{ type: "text", text: "new leaf" }] }),
    },
  };
  const res = (await fake.handlers.get("session_before_compact")!(
    {
      branchEntries,
      preparation: {
        messagesToSummarize: [],
        turnPrefixMessages: [],
        firstKeptEntryId: "e3",
        previousSummary: `earlier, sk-ant-${"Zq7Xw2Lm9Rt4".repeat(2)}`,
        tokensBefore: 5000,
      },
    } as never,
    ctx as never,
  )) as { compaction?: { summary?: string } } | undefined;
  assert.match(res?.compaction?.summary ?? "", /^earlier, \[REDACTED\]\n\n\[lcm:summary /);
});

test("adapter: the injected projection masks a key a stored node carries", async () => {
  const fake = makeFakePi();
  mod(fake.pi as never);
  const sessionFile = uniqueSessionFile();
  const entries: FakeEntry[] = [
    msgEntry("e1", "user", "same text"),
    msgEntry("e2", "assistant", "reply one"),
    msgEntry("e3", "user", "a third entry the node covers"),
    msgEntry("e4", "user", "x".repeat(81_000)),
    msgEntry("e5", "assistant", "same text"),
  ];
  await startSession(fake.handlers, entries, sessionFile);

  const secret = "sk-abcdefghijklmnop1234567890";
  const writer = new LcmStore(lcmDbPath(sessionFile));
  writer.insertSummary({
    kind: "leaf",
    text: `the key is ${secret} and the rest is noise`,
    tokens: 12,
    depth: 0,
    firstEntryId: "e1",
    lastEntryId: "e3",
    messageIds: writer.messagesInSpan("e1", "e3").map((m) => m.id),
  });
  writer.close();

  const messages = entries.flatMap((e) => sessionEntryToContextMessages(e as never));
  const res = (await fake.handlers.get("context")!(
    { messages } as never,
    {
      hasUI: false,
      sessionManager: sessionManagerOf(entries, sessionFile),
      getContextUsage: () => ({ tokens: 160_000, contextWindow: 200_000 }),
      model: { provider: "test", id: "test-model" },
    } as never,
  )) as { messages: Array<{ role: string; content?: unknown }> } | undefined;
  assert.ok(res, "occupancy 80% applies the swap");
  const injected = String(res.messages[0]!.content);
  assert.ok(injected.includes("[REDACTED]"), injected);
  assert.ok(!injected.includes(secret), "the stored key never reaches the model");
});

test("adapter: a terminal that is closed during a pass keeps the summaries that are finished", async () => {
  const fake = makeFakePi();
  mod(fake.pi as never);
  const sessionFile = uniqueSessionFile();
  const entries = agedEntries();
  entries[0] = msgEntry("e1", "user", `first ${"a".repeat(11_000)}`);
  entries[2] = msgEntry("e3", "user", `third ${"b".repeat(11_000)}`);
  await startSession(fake.handlers, entries, sessionFile);
  // The first part is answered, and the others never are.
  const ctx = kickCtx(sessionFile, entries, async (...args: unknown[]) => {
    if (!JSON.stringify(args).includes("first a")) await new Promise(() => {});
    return { content: [{ type: "text", text: "the first part" }] };
  });
  const messages = entries.flatMap((e) => sessionEntryToContextMessages(e as never));
  await fake.handlers.get("context")!({ messages } as never, ctx as never);
  await settle();
  const before = Date.now();
  await fake.handlers.get("session_shutdown")!({} as never, { mode: "tui" } as never);
  assert.ok(Date.now() - before < 1_000, "nobody waits for the others");
  const store = new LcmStore(lcmDbPath(sessionFile));
  assert.deepEqual(
    store.allSummaries().map((node) => [node.text, node.firstEntryId]),
    [["the first part", "e1"]],
  );
  store.close();
});

test("adapter: session_shutdown closes the store; later hooks no-op", async () => {
  const fake = makeFakePi();
  mod(fake.pi as never);
  const sessionFile = uniqueSessionFile();
  const entries = [msgEntry("e1", "user", "one message")];
  await startSession(fake.handlers, entries, sessionFile);

  await fake.handlers.get("session_shutdown")!({} as never, {} as never);
  entries.push(msgEntry("e2", "assistant", "arrived after shutdown"));
  await fake.handlers.get("turn_end")!(
    {} as never,
    { hasUI: false, sessionManager: sessionManagerOf(entries) } as never,
  );
  const reader = new LcmStore(lcmDbPath(sessionFile));
  assert.equal(reader.stats().messages, 1);
  assert.deepEqual(
    reader.messagesInSpan("e1", "e1").map((m) => m.text),
    ["one message"],
  );
  assert.equal(reader.grep("shutdown").length, 0);
  reader.close();
});

function turnCtx(entries: FakeEntry[]) {
  return { hasUI: false, sessionManager: sessionManagerOf(entries) } as never;
}

test("adapter: a session that ingests nothing leaves no store", async () => {
  const fake = makeFakePi();
  mod(fake.pi as never);
  const sessionFile = uniqueSessionFile();
  const entries: FakeEntry[] = [];
  await startSession(fake.handlers, entries, sessionFile);
  assert.equal(existsSync(lcmDbPath(sessionFile)), false, "an empty session writes no database");

  // Pi records the turn even when the model said nothing addressable.
  entries.push(msgEntry("e1", "assistant", "   "), msgEntry("e2", "assistant", ""));
  await fake.handlers.get("turn_end")!({} as never, turnCtx(entries));
  assert.equal(existsSync(lcmDbPath(sessionFile)), false, "whitespace alone writes no database");
});

test("adapter: reading a session with no store answers without creating one", async () => {
  const fake = makeFakePi();
  mod(fake.pi as never);
  const sessionFile = uniqueSessionFile();
  await startSession(fake.handlers, [], sessionFile);

  const grep = fake.tools.find((t) => t.name === "lcm_grep") as unknown as {
    execute: (id: string, params: unknown) => Promise<{ content: Array<{ text: string }> }>;
  };
  const answer = await grep.execute("t", { query: "anything" });
  assert.match(answer.content[0]!.text, /nothing has been ingested/);

  const notified: Array<[string, string]> = [];
  await fake.commands.get("lcm")!.handler("status", {
    mode: "tui",
    ui: { notify: (message: string, level: string) => void notified.push([message, level]) },
    sessionManager: sessionManagerOf([], sessionFile),
  } as never);
  assert.equal(notified.length, 1);
  assert.match(notified[0]![0], /nothing has been ingested/);

  assert.equal(
    await fake.handlers.get("context")!({ messages: [] } as never, {} as never),
    undefined,
  );
  assert.equal(
    await fake.handlers.get("session_before_compact")!(
      { preparation: { firstKeptEntryId: "e0" }, branchEntries: [] } as never,
      {} as never,
    ),
    undefined,
  );
  assert.equal(existsSync(lcmDbPath(sessionFile)), false, "a question is not a reason to write");
});

test("adapter: the store appears on the first turn that carries something", async () => {
  const fake = makeFakePi();
  mod(fake.pi as never);
  const sessionFile = uniqueSessionFile();
  const entries: FakeEntry[] = [];
  await startSession(fake.handlers, entries, sessionFile);

  entries.push(msgEntry("e1", "assistant", "\n\t "));
  await fake.handlers.get("turn_end")!({} as never, turnCtx(entries));
  assert.equal(existsSync(lcmDbPath(sessionFile)), false);

  entries.push(msgEntry("e2", "user", "the first real message"));
  await fake.handlers.get("turn_end")!({} as never, turnCtx(entries));
  const reader = new LcmStore(lcmDbPath(sessionFile));
  assert.equal(
    reader.stats().messages,
    1,
    "the whitespace turn stored nothing and was not replayed",
  );
  assert.deepEqual(
    reader.messagesInSpan("e2", "e2").map((m) => m.text),
    ["the first real message"],
  );
  reader.close();
});

test("adapter: a config problem reaches the UI with one and the metrics log without one", async () => {
  writeLcmConfig({ summarizer: ["a/one", "a/one"] });
  try {
    const fake = makeFakePi();
    mod(fake.pi as never);
    const sessionFile = uniqueSessionFile();

    await startSession(fake.handlers, [], sessionFile);
    const tag = basename(lcmDbPath(sessionFile));
    const problems = readFileSync(metricsPath(), "utf8")
      .trim()
      .split("\n")
      .map((l) => JSON.parse(l) as Record<string, unknown>)
      .filter((m) => m.session === tag && m.kind === "config-problem");
    assert.equal(problems.length, 1);
    assert.deepEqual(problems[0]!.problems, ['summarizer[1] repeats "a/one"; entry dropped']);

    const notified: string[] = [];
    const uiCtx = {
      ...makeStartCtx([], sessionFile),
      hasUI: true,
      ui: { notify: (message: string) => void notified.push(message) },
    };
    await fake.handlers.get("session_start")!({} as never, uiCtx as never);
    assert.equal(notified.length, 1);
    assert.match(notified[0]!, /summarizer\[1\] repeats "a\/one"/);
  } finally {
    removeWrittenConfig();
  }
});

function metricsSince(tag: string, mark: number): Array<Record<string, unknown>> {
  const raw = readFileSync(metricsPath(), "utf8").slice(mark).trim();
  if (!raw) return [];
  return raw
    .split("\n")
    .map((l) => JSON.parse(l) as Record<string, unknown>)
    .filter((m) => m.session === tag);
}

function metricsMark(): number {
  try {
    return readFileSync(metricsPath(), "utf8").length;
  } catch {
    return 0;
  }
}

function gatedCompleter() {
  let open = false;
  const parked: Array<() => void> = [];
  let inFlight = 0;
  let maxInFlight = 0;
  let calls = 0;
  return {
    complete: async () => {
      calls++;
      inFlight++;
      maxInFlight = Math.max(maxInFlight, inFlight);
      if (!open) await new Promise<void>((resolve) => parked.push(resolve));
      inFlight--;
      return { content: [{ type: "text", text: `summary ${calls}` }] };
    },
    release: () => {
      open = true;
      for (const resolve of parked.splice(0)) resolve();
    },
    stats: () => ({ calls, maxInFlight }),
  };
}

function agedEntries(): FakeEntry[] {
  return [
    msgEntry("e1", "user", "aged question"),
    msgEntry("e2", "assistant", "aged answer"),
    msgEntry("e3", "user", "aged follow-up"),
    msgEntry("e4", "user", "x".repeat(81_000)),
    msgEntry("e5", "assistant", "kept"),
  ];
}

function kickCtx(sessionFile: string, entries: FakeEntry[], complete: () => Promise<unknown>) {
  return {
    hasUI: false,
    sessionManager: sessionManagerOf(entries, sessionFile),
    getContextUsage: () => ({ tokens: 160_000, contextWindow: 200_000 }),
    model: { provider: "test", id: "test-model" },
    modelRegistry: { find: () => ({ provider: "test", id: "test-model" }), complete },
  };
}

function blockingEvent(entries: FakeEntry[]) {
  return {
    branchEntries: entries,
    preparation: {
      messagesToSummarize: [],
      turnPrefixMessages: [],
      firstKeptEntryId: "e4",
      tokensBefore: 5000,
    },
  };
}

async function settle(): Promise<void> {
  for (let i = 0; i < 20; i++) await new Promise((r) => setTimeout(r, 1));
}

test("adapter: async compaction is single-flight and drains the newest queued span", async () => {
  const fake = makeFakePi();
  mod(fake.pi as never);
  const sessionFile = uniqueSessionFile();
  const entries = agedEntries();
  await startSession(fake.handlers, entries, sessionFile);
  const tag = basename(lcmDbPath(sessionFile));
  const mark = metricsMark();
  const gated = gatedCompleter();
  const ctx = kickCtx(sessionFile, entries, gated.complete);
  const messages = entries.flatMap((e) => sessionEntryToContextMessages(e as never));
  const kick = () => fake.handlers.get("context")!({ messages } as never, ctx as never);

  await kick();
  assert.equal(gated.stats().calls, 1, "the first kick starts a pass");
  await kick();
  await kick();
  assert.equal(gated.stats().calls, 1, "kicks while a pass runs do not start another");

  gated.release();
  await settle();
  const events = metricsSince(tag, mark);
  assert.equal(gated.stats().maxInFlight, 1, "passes never overlap");
  const queued = events.filter((m) => m.kind === "compaction-queued");
  assert.equal(queued.length, 1, "one record for the drained queue");
  assert.equal(queued[0]!.queued, 2, "both kicks that arrived during the pass are counted");
  assert.equal(
    events.filter((m) => m.kind === "compaction-complete").length,
    2,
    "exactly one follow-up pass ran",
  );
});

/** A plain chat, one request per turn, in a small window: every answer is about
 * a fifth of it. Returns what each request sent and the rows it left. */
async function plainChat(turns: number, answer: () => Promise<unknown>) {
  const contextWindow = 16_000;
  writeLcmConfig({ keepRecentTokens: 2_000 });
  try {
    const fake = makeFakePi();
    mod(fake.pi as never);
    const sessionFile = uniqueSessionFile();
    const entries: FakeEntry[] = [msgEntry("u0", "user", "question 0")];
    await startSession(fake.handlers, entries, sessionFile);
    const mark = metricsMark();
    const ctx = kickCtx(sessionFile, entries, answer);
    const sent: AgentMessages[] = [];
    let tokens = 100;
    for (let t = 0; t < turns; t++) {
      const messages = entries.flatMap((e) => sessionEntryToContextMessages(e as never));
      const usage = { tokens, contextWindow };
      const result = (await fake.handlers.get("context")!(
        { messages } as never,
        { ...ctx, getContextUsage: () => usage } as never,
      )) as { messages: AgentMessages } | undefined;
      sent.push(result?.messages ?? messages);
      await new Promise((resolve) => setTimeout(resolve, 0));
      entries.push(msgEntry(`a${t}`, "assistant", `answer ${t} ${"x".repeat(12_000)}`));
      entries.push(msgEntry(`u${t + 1}`, "user", `question ${t + 1}`));
      tokens = Math.ceil(contextChars(sent[t]!) / CHARS_PER_TOKEN) + 3_000;
      await fake.handlers.get("turn_end")!({} as never, ctx as never);
    }
    await fake.handlers.get("session_shutdown")!({} as never, {} as never);
    return { sent, rows: metricsSince(basename(lcmDbPath(sessionFile)), mark) };
  } finally {
    removeWrittenConfig();
  }
}

test("adapter: a plain chat is replaced at the swap line", async () => {
  let calls = 0;
  const { sent, rows } = await plainChat(9, async () => {
    calls++;
    return { content: [{ type: "text", text: `summary ${calls}` }] };
  });
  assert.equal(rows.filter((m) => m.kind === "swap-applied").length, 1);
  const fronts = sent.map((messages) => JSON.stringify(messages[0]));
  assert.equal(
    fronts.filter((front, i) => i > 0 && front !== fronts[i - 1]).length,
    1,
    "the front of the request changes with a replacement only",
  );
});

test("adapter: a pass whose model changed under it is discarded and re-run", async () => {
  const fake = makeFakePi();
  mod(fake.pi as never);
  const sessionFile = uniqueSessionFile();
  const entries = agedEntries();
  await startSession(fake.handlers, entries, sessionFile);
  const tag = basename(lcmDbPath(sessionFile));
  const mark = metricsMark();
  const gated = gatedCompleter();
  const ctx = kickCtx(sessionFile, entries, gated.complete);
  const messages = entries.flatMap((e) => sessionEntryToContextMessages(e as never));

  await fake.handlers.get("context")!({ messages } as never, ctx as never);
  assert.equal(gated.stats().calls, 1, "the pass is parked in the model call");

  const switched = { ...ctx, model: { provider: "test", id: "other-model" } };
  await fake.handlers.get("context")!({ messages } as never, switched as never);
  assert.equal(gated.stats().calls, 1, "the parked pass still owns the slot");

  gated.release();
  await settle();

  const stale = metricsSince(tag, mark).filter((m) => m.kind === "compaction-stale");
  assert.equal(stale.length, 1, "one row for the pass that was dropped");
  assert.equal(stale[0]!.reason, "model-changed");
  assert.deepEqual(stale[0]!.changed, []);
  assert.equal(stale[0]!.stage, "async");
  assert.equal(stale[0]!.entryId, "e3", "the last entry the pass reached");
  assert.ok(Number(stale[0]!.dropped) >= 1, "the rows it wrote were deleted");
  assert.equal(
    metricsSince(tag, mark).filter((m) => m.kind === "compaction-abandoned").length,
    0,
    "a stale pass is counted as stale, not as abandoned",
  );

  const complete = metricsSince(tag, mark).filter((m) => m.kind === "compaction-complete");
  assert.equal(complete.length, 2, "the queued pass summarized the span again");
  const reader = new LcmStore(lcmDbPath(sessionFile));
  assert.ok(reader.stats().summaries > 0, "the second pass left its rows in place");
  reader.close();
});

test.each(["a2", "r1"])(
  "adapter: the tail starts at the same message for Pi and for the store, summary from %s on",
  async (start) => {
    const call = (id: string) => [{ type: "toolCall", id, name: "read", arguments: {} }];
    const body = (id: string) => `${id} ${"x".repeat(6_000)}`;
    const result = (id: string) => ({
      ...msgEntry(`r${id}`, "toolResult", body(id)),
      message: { role: "toolResult", toolCallId: id, content: body(id) },
    });
    const steps = (from: number, to: number) =>
      Array.from({ length: to - from }, (_, i) => String(from + i)).flatMap((id) => [
        msgEntry(`a${id}`, "assistant", call(id)),
        result(id),
      ]);
    const compaction = (id: string, firstKeptEntryId: string): FakeEntry => ({
      id,
      type: "compaction",
      summary: `summary ${id}`,
      firstKeptEntryId,
      tokensBefore: 10,
      timestamp: "2026-01-01T00:00:00.000Z",
    });
    // The second compaction keeps messages from before the first one, and a retry
    // has taken a message out again. Pi lists both entries and sends neither, and
    // a system message is sent but not part of the event.
    const branch: FakeEntry[] = [
      msgEntry("u0", "user", "question"),
      ...steps(0, 4),
      compaction("c1", "a1"),
      ...steps(4, 7),
      compaction("c2", "a2"),
      ...steps(7, 13),
      msgEntry("gone", "assistant", "an answer that failed"),
      { id: "edit", type: "context_edit", targetId: "gone", replacement: null },
      msgEntry("s1", "system", "new instructions"),
      ...steps(13, 14),
      msgEntry("u1", "user", "go on"),
      ...steps(14, 16),
    ];
    const linked = branch.map((entry, i) => ({ ...entry, parentId: branch[i - 1]?.id ?? null }));
    const leaf = linked[linked.length - 1]!.id;
    const projection = buildSessionProjection(linked as never, leaf);
    const messages = projection.messages.filter((message) => message.role !== "system");

    writeLcmConfig({ keepRecentTokens: 2_000 });
    try {
      const fake = makeFakePi();
      mod(fake.pi as never);
      const sessionFile = uniqueSessionFile();
      await startSession(fake.handlers, linked, sessionFile);
      const writer = new LcmStore(lcmDbPath(sessionFile));
      const { id } = writer.insertSummary({
        kind: "leaf",
        text: "ready summary",
        tokens: 5,
        depth: 0,
        // Pi's second compaction can also have cut through the summary.
        firstEntryId: start,
        lastEntryId: "r12",
        messageIds: writer.messagesInSpan(start, "r12").map((m) => m.id),
      });
      writer.close();
      const ctx = {
        ...kickCtx(sessionFile, linked, async () => ({ content: [] })),
        sessionManager: {
          ...sessionManagerOf(linked, sessionFile),
          buildSessionProjection: () => projection,
        },
      };
      const sent = (await fake.handlers.get("context")!({ messages } as never, ctx as never)) as {
        messages: Array<{ role: string; content: unknown }>;
      };
      assert.ok(JSON.stringify(sent.messages[0]).includes(`[lcm:summary #${id} `));
      assert.deepEqual(sent.messages[1]!.content, call("13"), "the first message after r12");
      await fake.handlers.get("session_shutdown")!({} as never, {} as never);
    } finally {
      removeWrittenConfig();
    }
  },
);

test("adapter: queued passes count against the limit, however often a pass is discarded", async () => {
  const fake = makeFakePi();
  mod(fake.pi as never);
  const sessionFile = uniqueSessionFile();
  const entries = agedEntries();
  await startSession(fake.handlers, entries, sessionFile);
  const mark = metricsMark();
  let release = (): void => {};
  const ctx = kickCtx(
    sessionFile,
    entries,
    () =>
      new Promise((resolve) => {
        release = () => resolve({ content: [{ type: "text", text: "summary" }] });
      }),
  );
  const messages = entries.flatMap((e) => sessionEntryToContextMessages(e as never));
  // Every request comes from the other model, so every pass is stale when it ends.
  for (let turn = 0; turn < 8; turn++) {
    const model = { provider: "test", id: `model-${turn % 2}` };
    const finish = release;
    await fake.handlers.get("context")!({ messages } as never, { ...ctx, model } as never);
    finish();
    await settle();
  }
  const rows = metricsSince(basename(lcmDbPath(sessionFile)), mark);
  assert.equal(rows.filter((m) => m.kind === "compaction-stale").length, 3);
  await fake.handlers.get("session_shutdown")!({} as never, {} as never);
});

test("adapter: a pass whose summarizer fails stores no cut text, and the messages stay", async () => {
  const fake = makeFakePi();
  mod(fake.pi as never);
  const sessionFile = uniqueSessionFile();
  const entries = agedEntries();
  await startSession(fake.handlers, entries, sessionFile);
  const tag = basename(lcmDbPath(sessionFile));
  const mark = metricsMark();
  const ctx = kickCtx(sessionFile, entries, () => Promise.reject(new Error("summarizer down")));
  const messages = entries.flatMap((e) => sessionEntryToContextMessages(e as never));

  await fake.handlers.get("context")!({ messages } as never, ctx as never);
  await settle();

  const rows = metricsSince(tag, mark);
  assert.equal(rows.filter((m) => m.kind === "summary-fallback-stored").length, 0);
  assert.equal(rows.filter((m) => m.kind === "compaction-incomplete").length, 1);
  assert.equal(rows.filter((m) => m.kind === "compaction-error").length, 0);

  const reader = new LcmStore(lcmDbPath(sessionFile));
  assert.equal(reader.stats().summaries, 0);
  assert.ok(reader.uncoveredMessagesInSpan("e1", "e3").length > 0, "a later pass tries again");
  reader.close();
});

test("adapter: rows a dead process left are reaped by the next pass and counted", async () => {
  const fake = makeFakePi();
  mod(fake.pi as never);
  const sessionFile = uniqueSessionFile();
  const entries = agedEntries();
  await startSession(fake.handlers, entries, sessionFile);
  const tag = basename(lcmDbPath(sessionFile));
  const mark = metricsMark();

  leaveCrashedRun(lcmDbPath(sessionFile), { first: "e1", last: "e3" });

  const gated = gatedCompleter();
  const ctx = kickCtx(sessionFile, entries, gated.complete);
  const messages = entries.flatMap((e) => sessionEntryToContextMessages(e as never));
  await fake.handlers.get("context")!({ messages } as never, ctx as never);
  gated.release();
  await settle();

  const abandoned = metricsSince(tag, mark).filter((m) => m.kind === "compaction-abandoned");
  assert.equal(abandoned.length, 1, "the reap is recorded once, by the pass that ran it");
  assert.ok(Number(abandoned[0]!.dropped) >= 1, "the dead process's row is the count");
  assert.equal(abandoned[0]!.stage, "async");

  const reader = new LcmStore(lcmDbPath(sessionFile));
  assert.equal(reader.stats().summaries, 1, "only the pass's own leaf is memory");
  assert.notEqual(
    reader.frontier("e1", "e3")[0]?.text,
    "a row nobody will commit",
    "the dead row is gone, not committed",
  );
  reader.close();
});

test("adapter: a pass whose conditions still hold writes no stale row", async () => {
  const fake = makeFakePi();
  mod(fake.pi as never);
  const sessionFile = uniqueSessionFile();
  const entries = agedEntries();
  await startSession(fake.handlers, entries, sessionFile);
  const tag = basename(lcmDbPath(sessionFile));
  const mark = metricsMark();
  const gated = gatedCompleter();
  const ctx = kickCtx(sessionFile, entries, gated.complete);
  const messages = entries.flatMap((e) => sessionEntryToContextMessages(e as never));

  await fake.handlers.get("context")!({ messages } as never, ctx as never);
  gated.release();
  await settle();

  const events = metricsSince(tag, mark);
  assert.equal(events.filter((m) => m.kind === "compaction-stale").length, 0);
  assert.equal(events.filter((m) => m.kind === "compaction-complete").length, 1);
});

test("adapter: the blocking pass waits for the async pass instead of racing it", async () => {
  const fake = makeFakePi();
  mod(fake.pi as never);
  const sessionFile = uniqueSessionFile();
  const entries = agedEntries();
  await startSession(fake.handlers, entries, sessionFile);
  const tag = basename(lcmDbPath(sessionFile));
  const mark = metricsMark();
  const gated = gatedCompleter();
  const ctx = kickCtx(sessionFile, entries, gated.complete);
  const messages = entries.flatMap((e) => sessionEntryToContextMessages(e as never));

  await fake.handlers.get("context")!({ messages } as never, ctx as never);
  assert.equal(gated.stats().calls, 1, "an async pass is in flight");
  const blocking = fake.handlers.get("session_before_compact")!(
    blockingEvent(entries) as never,
    ctx as never,
  );
  await settle();
  assert.equal(
    gated.stats().calls,
    1,
    "the blocking pass waited rather than starting a second pass",
  );

  gated.release();
  const res = (await blocking) as { compaction?: { summary?: string } } | undefined;
  assert.ok(res?.compaction, "the blocking pass ran once the async pass settled");
  assert.equal(gated.stats().maxInFlight, 1, "no two passes were ever in flight together");
  const awaited = metricsSince(tag, mark).filter((m) => m.kind === "compaction-awaited");
  assert.equal(awaited.length, 1);
  assert.equal(awaited[0]!.timedOut, false);
  assert.ok(Number(awaited[0]!.elapsedMs) >= 0);
});

test("adapter: a pass that never settles is cleared after the watchdog interval", async () => {
  vi.useFakeTimers({ toFake: ["Date"] });
  try {
    const fake = makeFakePi();
    mod(fake.pi as never);
    const sessionFile = uniqueSessionFile();
    const entries = agedEntries();
    await startSession(fake.handlers, entries, sessionFile);
    const tag = basename(lcmDbPath(sessionFile));
    const mark = metricsMark();
    const gated = gatedCompleter();
    const signals: Array<AbortSignal | undefined> = [];
    const ctx = kickCtx(sessionFile, entries, (...args: unknown[]) => {
      signals.push((args[2] as { signal?: AbortSignal } | undefined)?.signal);
      return gated.complete();
    });
    const messages = entries.flatMap((e) => sessionEntryToContextMessages(e as never));

    vi.setSystemTime(1_000_000);
    await fake.handlers.get("context")!({ messages } as never, ctx as never);
    assert.equal(gated.stats().calls, 1, "the pass is parked in the model call");
    vi.setSystemTime(1_000_000 + 5 * 60_000 + 1);
    await fake.handlers.get("context")!({ messages } as never, ctx as never);
    const cleared = metricsSince(tag, mark).filter((m) => m.kind === "compaction-timeout-cleared");
    assert.equal(cleared.length, 1);
    assert.ok(Number(cleared[0]!.elapsedMs) >= 5 * 60_000);
    assert.equal(gated.stats().calls, 2);
    assert.deepEqual(
      signals.map((signal) => signal?.aborted),
      [true, false],
      "the old request no longer keeps the process, and the new one goes on",
    );
    gated.release();
    vi.useRealTimers();
    await settle();
  } finally {
    vi.useRealTimers();
  }
});

test("adapter: the blocking pass gives up waiting at the bound and records the timeout", async () => {
  vi.useFakeTimers();
  try {
    const fake = makeFakePi();
    mod(fake.pi as never);
    const sessionFile = uniqueSessionFile();
    const entries = agedEntries();
    await startSession(fake.handlers, entries, sessionFile);
    const tag = basename(lcmDbPath(sessionFile));
    const mark = metricsMark();
    const gated = gatedCompleter();
    const ctx = kickCtx(sessionFile, entries, gated.complete);
    const messages = entries.flatMap((e) => sessionEntryToContextMessages(e as never));

    await fake.handlers.get("context")!({ messages } as never, ctx as never);
    const blocking = fake.handlers.get("session_before_compact")!(
      blockingEvent(entries) as never,
      ctx as never,
    );
    await vi.advanceTimersByTimeAsync(1000);
    assert.equal(gated.stats().calls, 1, "still waiting inside the bound");
    await vi.advanceTimersByTimeAsync(20_000);
    gated.release();
    const res = (await blocking) as { compaction?: { summary?: string } } | undefined;
    assert.ok(res?.compaction, "the blocking pass proceeds on its own after the bound");
    assert.match(
      String(res?.compaction?.summary),
      /lcm:summary/,
      "the span another live run claimed is rendered from the text that run wrote",
    );
    assert.equal(
      metricsSince(tag, mark).filter((m) => m.kind === "compaction-error").length,
      0,
      "losing a span to a live run is a collision, not an error",
    );
    const awaited = metricsSince(tag, mark).filter((m) => m.kind === "compaction-awaited");
    assert.equal(awaited.length, 1);
    assert.equal(awaited[0]!.timedOut, true);
    assert.ok(Number(awaited[0]!.elapsedMs) >= 20_000);
    await vi.advanceTimersByTimeAsync(1000);
  } finally {
    vi.useRealTimers();
  }
});

test("adapter: a compaction next to a hanging pass keeps what that pass has stored", async () => {
  vi.useFakeTimers();
  try {
    const fake = makeFakePi();
    mod(fake.pi as never);
    const sessionFile = uniqueSessionFile();
    const entries = agedEntries();
    await startSession(fake.handlers, entries, sessionFile);
    const store = new LcmStore(lcmDbPath(sessionFile));
    // With e2 in a summary, e1 and e3 each get a call of their own.
    store.insertSummary({
      kind: "leaf",
      text: "leaf over e2",
      tokens: 4,
      depth: 0,
      firstEntryId: "e2",
      lastEntryId: "e2",
      messageIds: [store.messageByEntryId("e2")!.id],
    });
    let hung = false;
    const complete = async (_model: unknown, request: { messages: unknown }) => {
      const first = JSON.stringify(request.messages).includes("aged question");
      if (!first && !hung) {
        hung = true;
        await new Promise(() => {});
      }
      return { content: [{ type: "text", text: `leaf over ${first ? "e1" : "e3"}` }] };
    };
    const ctx = kickCtx(sessionFile, entries, complete as never);
    const messages = entries.flatMap((e) => sessionEntryToContextMessages(e as never));
    await fake.handlers.get("context")!({ messages } as never, ctx as never);
    const blocking = fake.handlers.get("session_before_compact")!(
      blockingEvent(entries) as never,
      ctx as never,
    );
    await vi.advanceTimersByTimeAsync(21_000);
    assert.ok(hung);
    const res = (await blocking) as { compaction?: { summary?: string } } | undefined;
    assert.deepEqual(res?.compaction?.summary?.match(/leaf over e\d/g), [
      "leaf over e1",
      "leaf over e2",
      "leaf over e3",
    ]);
    // The hanging pass never commits, and Pi has dropped the messages.
    assert.equal(store.frontier("e1", "e3").length, 3);
    store.close();
  } finally {
    vi.useRealTimers();
  }
});

test("adapter: report and dump find the rows this extension wrote for the session", async () => {
  const rowsOf = async (sessionFile: string, entries: FakeEntry[]) => {
    const fake = makeFakePi();
    mod(fake.pi as never);
    await startSession(fake.handlers, entries, sessionFile);
    const ctx = kickCtx(sessionFile, entries, async () => ({ content: [] }));
    const messages = entries.flatMap((e) => sessionEntryToContextMessages(e as never));
    await fake.handlers.get("context")!({ messages } as never, ctx as never);
    await settle();
    return fake;
  };
  await rowsOf(uniqueSessionFile(), agedEntries());
  const sessionFile = uniqueSessionFile();
  const fake = await rowsOf(sessionFile, agedEntries());
  const written = metricsSince(basename(lcmDbPath(sessionFile)), 0).length;
  assert.ok(written > 0);
  const said: string[] = [];
  const run = (command: string) =>
    fake.commands.get("lcm")!.handler(command, {
      mode: "tui",
      ui: { notify: (message: string) => void said.push(message) },
      sessionManager: sessionManagerOf([], sessionFile),
    } as never);
  await run("report");
  assert.ok(said.at(-1)!.includes(`\n${written} rows across `), said.at(-1));
  await run("dump");
  assert.ok(said.at(-1)!.includes(`\nmetrics: ${written} row(s) for this session`), said.at(-1));
});

test("adapter: Pi's own head compaction is recorded once, with the occupancy of that turn", async () => {
  const fake = makeFakePi();
  mod(fake.pi as never);
  const sessionFile = uniqueSessionFile();
  const entries: FakeEntry[] = [
    msgEntry("e0", "user", "a turn before pi compacted"),
    {
      id: "c0",
      type: "message",
      message: { role: "compactionSummary", summary: "pi compacted the head" },
    },
  ];
  const usage = { tokens: 120_000, contextWindow: 128_000 };
  await fake.handlers.get("session_start")!(
    {} as never,
    {
      ...makeStartCtx(entries, sessionFile),
      getContextUsage: () => usage,
    } as never,
  );

  const tag = basename(lcmDbPath(sessionFile));
  const rows = (kind: string) =>
    readFileSync(metricsPath(), "utf8")
      .trim()
      .split("\n")
      .map((l) => JSON.parse(l) as Record<string, unknown>)
      .filter((m) => m.kind === kind && m.session === tag);
  const sightings = rows("pi-compaction");
  assert.equal(sightings.length, 1, "one head compaction, one row");
  assert.equal(sightings[0]!.entryId, "c0");
  assert.equal(sightings[0]!.tokens, 120_000);
  assert.equal(sightings[0]!.window, 128_000);

  await fake.handlers.get("session_start")!(
    {} as never,
    {
      ...makeStartCtx(entries, sessionFile),
      getContextUsage: () => usage,
    } as never,
  );
  assert.equal(rows("pi-compaction").length, 1, "a re-ingest adds no row");
});

test("adapter: a large tool result whose call named a path is externalized at ingest", async () => {
  const fake = makeFakePi();
  mod(fake.pi as never);
  const sessionFile = uniqueSessionFile();
  const body = JSON.stringify(
    Array.from({ length: 1500 }, (_, i) => ({ id: i, name: `row ${i}` })),
  );
  assert.ok(body.length > 32_000, "over the default threshold, so the test states why it fires");
  const entries: FakeEntry[] = [
    msgEntry("e1", "assistant", [
      { type: "toolCall", id: "c1", name: "read", arguments: { path: "/x/big.json" } },
    ]),
    {
      id: "e2",
      type: "message",
      message: {
        role: "toolResult",
        toolCallId: "c1",
        toolName: "read",
        content: [{ type: "text", text: body }],
      },
    },
    msgEntry("e3", "assistant", [
      { type: "toolCall", id: "c2", name: "read", arguments: { path: "/x/small.json" } },
    ]),
    {
      id: "e4",
      type: "message",
      message: {
        role: "toolResult",
        toolCallId: "c2",
        toolName: "read",
        content: [{ type: "text", text: "{}" }],
      },
    },
  ];
  const mark = metricsMark();
  await startSession(fake.handlers, entries, sessionFile);
  const reader = new LcmStore(lcmDbPath(sessionFile));
  assert.equal(reader.stats().files, 1, "only the body over the threshold got a handle");
  assert.equal(reader.allFiles()[0]!.path, "/x/big.json");
  assert.equal(reader.allFiles()[0]!.kind, "json");
  assert.equal(reader.messageByEntryId("e2")!.text, body);
  assert.deepEqual(reader.fileIdsForMessages([reader.messageByEntryId("e4")!.id]), []);
  reader.close();
  const tag = basename(lcmDbPath(sessionFile));
  const events = metricsSince(tag, mark);
  const rows = events.filter((m) => m.kind === "file-externalized");
  assert.equal(rows.length, 1);
  assert.deepEqual(
    [rows[0]!.entryId, rows[0]!.path, rows[0]!.fileKind, rows[0]!.bytes],
    ["e2", "/x/big.json", "json", body.length],
  );
});

function branchedEntries(): FakeEntry[] {
  return [
    { id: "r", type: "message", parentId: null, message: { role: "user", content: "root" } },
    {
      id: "a1",
      type: "message",
      parentId: "r",
      message: { role: "assistant", content: "branch A" },
    },
    {
      id: "a2",
      type: "message",
      parentId: "a1",
      message: { role: "user", content: "abandoned fact" },
    },
    { id: "b1", type: "message", parentId: "r", message: { role: "assistant", content: "kept" } },
  ];
}

test("adapter: session_start tombstones the entries outside the active path", async () => {
  const fake = makeFakePi();
  mod(fake.pi as never);
  const sessionFile = uniqueSessionFile();
  const entries = branchedEntries();
  await startSession(fake.handlers, entries, sessionFile);
  const reader = new LcmStore(lcmDbPath(sessionFile));
  assert.equal(reader.stats().messages, 4, "every entry is still ingested");
  assert.equal(reader.stats().removedMessages, 2);
  assert.deepEqual(reader.grep("abandoned"), [], "search skips it");
  assert.equal(reader.grep("abandoned", { includeRemoved: true }).length, 1);
  reader.close();
});

test("adapter: session_tree flips the marks and records what changed", async () => {
  const fake = makeFakePi();
  mod(fake.pi as never);
  const sessionFile = uniqueSessionFile();
  const entries = branchedEntries();
  await startSession(fake.handlers, entries, sessionFile);
  const mark = metricsMark();
  const tag = basename(lcmDbPath(sessionFile));
  const ctx = makeStartCtx(entries, sessionFile);

  await fake.handlers.get("session_tree")!(
    { oldLeafId: "b1", newLeafId: "a2" } as never,
    ctx as never,
  );
  const reader = new LcmStore(lcmDbPath(sessionFile));
  assert.equal(reader.stats().removedMessages, 1, "b1 is the only removed entry now");
  assert.deepEqual(reader.grep("abandoned").length, 1, "the restored branch is searchable");
  assert.equal(reader.grep("kept").length, 0);
  reader.close();
  const rows = metricsSince(tag, mark).filter((m) => m.kind === "branch-removed");
  assert.equal(rows.length, 1);
  assert.deepEqual([rows[0]!.removed, rows[0]!.restored], [1, 2]);

  const after = metricsMark();
  await fake.handlers.get("session_tree")!(
    { oldLeafId: "a2", newLeafId: "a2" } as never,
    ctx as never,
  );
  assert.deepEqual(
    metricsSince(tag, after).filter((m) => m.kind === "branch-removed"),
    [],
  );
});

test("adapter: a compaction-trimmed context list is not a tombstone signal", async () => {
  // The trap: buildContextEntries drops the summarized head, so reconciling
  // against it would tombstone everything Pi compacted. The walk is getBranch.
  const fake = makeFakePi();
  mod(fake.pi as never);
  const sessionFile = uniqueSessionFile();
  const entries = branchedEntries();
  const ctx = {
    ...makeStartCtx(entries, sessionFile),
    sessionManager: {
      ...sessionManagerOf(entries, sessionFile),
      buildContextEntries: () => entries.slice(-1),
    },
  };
  await fake.handlers.get("session_start")!({} as never, ctx as never);
  const reader = new LcmStore(lcmDbPath(sessionFile));
  assert.equal(reader.stats().messages, 4);
  assert.equal(
    reader.stats().removedMessages,
    2,
    "only the abandoned branch, not the trimmed head",
  );
  assert.deepEqual(reader.grep("root").length, 1);
  reader.close();
});

test("adapter: a reported count from another turn is replaced by the estimate", async () => {
  const fake = makeFakePi();
  mod(fake.pi as never);
  const sessionFile = uniqueSessionFile();
  const entries: FakeEntry[] = [
    msgEntry("e1", "user", "x".repeat(700_000)),
    msgEntry("e2", "assistant", "done"),
  ];
  await startSession(fake.handlers, entries, sessionFile);
  const tag = basename(lcmDbPath(sessionFile));
  const mark = metricsMark();
  const messages = entries.flatMap((e) => sessionEntryToContextMessages(e as never));
  await fake.handlers.get("context")!(
    { messages } as never,
    {
      hasUI: false,
      sessionManager: sessionManagerOf(entries, sessionFile),
      getContextUsage: () => ({ tokens: 5_000, contextWindow: 200_000 }),
      model: { provider: "test", id: "test-model" },
    } as never,
  );
  const rows = metricsSince(tag, mark);
  const decision = rows.find((m) => m.kind === "context-decision");
  assert.ok(decision, "the turn records a decision");
  const expected = Math.ceil(contextChars(messages) / CHARS_PER_TOKEN);
  assert.ok(expected > 150_000, "the fixture dwarfs the reported count");
  assert.equal(decision.tokens, expected, "the estimate stands in for the stale count");
  assert.equal(decision.tokensEstimated, true);
  assert.ok(
    Number(decision.occupancy) > 0.8,
    "the occupancy the thresholds read is the estimate's, not the stale count's",
  );
  assert.equal(
    rows.filter((m) => m.kind === "estimate-calibrated").length,
    0,
    "a substituted pair is not a calibration sample",
  );
});

test("adapter: a reported count that fits the context on hand is used as it arrives", async () => {
  const fake = makeFakePi();
  mod(fake.pi as never);
  const sessionFile = uniqueSessionFile();
  const entries: FakeEntry[] = [
    msgEntry("e1", "user", "small talk"),
    msgEntry("e2", "assistant", "small reply"),
  ];
  await startSession(fake.handlers, entries, sessionFile);
  const tag = basename(lcmDbPath(sessionFile));
  const mark = metricsMark();
  const usage = { tokens: 100_000, contextWindow: 200_000 };
  const drive = async () =>
    fake.handlers.get("context")!(
      { messages: entries.flatMap((e) => sessionEntryToContextMessages(e as never)) } as never,
      {
        hasUI: false,
        sessionManager: sessionManagerOf(entries, sessionFile),
        getContextUsage: () => usage,
        model: { provider: "test", id: "test-model" },
      } as never,
    );
  await endRequest(fake, { tokens: 90_000 });
  await drive();
  entries.push(msgEntry("e3", "user", "b".repeat(400_000)));
  usage.tokens = 200_000;
  await drive();
  const rows = metricsSince(tag, mark);
  const decisions = rows.filter((m) => m.kind === "context-decision");
  assert.deepEqual(
    decisions.map((d) => d.tokens),
    [100_000, 200_000],
    "a count that fits the context on hand is the number the thresholds read",
  );
  assert.equal(
    decisions.some((d) => "tokensEstimated" in d),
    false,
    "and no decision says its number was estimated",
  );
  const calibrated = rows.find((m) => m.kind === "estimate-calibrated");
  assert.ok(calibrated, "the pair is still a calibration sample");
  assert.equal(calibrated.tokens, 100_000);
  assert.equal(calibrated.samples, 1);
  assert.ok(
    Number(calibrated.chars) > 400_000 && Number(calibrated.chars) < 400_100,
    "the growth is the 400k characters added, plus the message wrapper",
  );
});

const DWARFED_HEAD = 700_000;
/** Small enough that the projection's count is over a quarter of the raw
 * estimate, so the stale share alone cannot tell the two contexts apart. */
const COMPARABLE_HEAD = 160_000;

/** When every answer here is written, unless a test says otherwise. */
const ANSWERED_AT = 1_000;

/** How Pi ends the request a context hook answered, with the count it measured. */
async function endRequest(
  fake: FakePi,
  end: { tokens?: number; stopReason?: string; errorMessage?: string } = {},
): Promise<void> {
  const { tokens = 0, stopReason = "stop", errorMessage } = end;
  await fake.handlers.get("message_end")!(
    {
      message: {
        role: "assistant",
        stopReason,
        errorMessage,
        timestamp: ANSWERED_AT,
        usage: { input: tokens, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: tokens },
      },
    } as never,
    {} as never,
  );
}

type Ending = "ok" | "error" | "aborted" | "uncounted";

async function pinnedSession(headChars = DWARFED_HEAD, swapEnds: Ending = "ok") {
  const fake = makeFakePi();
  mod(fake.pi as never);
  const sessionFile = uniqueSessionFile();
  const entries: FakeEntry[] = [
    msgEntry("e1", "user", "x".repeat(headChars)),
    msgEntry("e2", "assistant", "reply one"),
    msgEntry("e3", "assistant", "reply two"),
    msgEntry("e4", "user", "y".repeat(81_000)),
    msgEntry("e5", "assistant", "latest reply"),
  ];
  await startSession(fake.handlers, entries, sessionFile);
  const writer = new LcmStore(lcmDbPath(sessionFile));
  writer.insertSummary({
    kind: "leaf",
    text: "summary of e1..e3",
    tokens: 5,
    depth: 0,
    firstEntryId: "e1",
    lastEntryId: "e3",
    messageIds: writer.messagesInSpan("e1", "e3").map((m) => m.id),
  });
  writer.close();

  const tag = basename(lcmDbPath(sessionFile));
  const drive = async (
    tokens: number,
    on: { model?: string; window?: number; ends?: Ending; added?: unknown[] } = {},
  ) => {
    const mark = metricsMark();
    const messages = [
      ...entries.flatMap((e) => sessionEntryToContextMessages(e as never)),
      ...((on.added ?? []) as never[]),
    ];
    const res = (await fake.handlers.get("context")!(
      { messages } as never,
      {
        hasUI: false,
        sessionManager: sessionManagerOf(entries, sessionFile),
        getContextUsage: () => ({ tokens, contextWindow: on.window ?? 200_000 }),
        model: { provider: "test", id: on.model ?? "test-model" },
      } as never,
    )) as { messages: unknown[] } | undefined;
    const { ends = "ok" } = on;
    if (ends === "ok") await endRequest(fake, { tokens });
    else await endRequest(fake, { stopReason: ends === "uncounted" ? "stop" : ends });
    const rows = metricsSince(tag, mark);
    const decision = rows.find((m) => m.kind === "context-decision");
    assert.ok(decision, "the turn records a decision");
    return {
      messages: res?.messages,
      decision,
      rows,
      rawTokens: Math.ceil(contextChars(messages) / CHARS_PER_TOKEN),
    };
  };
  const swapped = await drive(190_000, { ends: swapEnds });
  assert.equal(swapped.decision.action, "consider-apply");
  assert.equal(swapped.messages?.length, 3, "the fixture pins a projection");
  const ratio = (): number | null | undefined => {
    const reader = new LcmStore(lcmDbPath(sessionFile));
    try {
      return reader.getModelState("test/test-model")?.charsPerToken;
    } finally {
      reader.close();
    }
  };
  /** Three turns of 4,000 characters and 1,000 tokens each, on the projection. */
  const calibrated = async (): Promise<number> => {
    await drive(25_000);
    for (const turn of [1, 2, 3]) {
      entries.push(msgEntry(`grow-${turn}`, "assistant", "z".repeat(4_000)));
      await drive(25_000 + turn * 1_000);
    }
    const settled = ratio();
    assert.ok(settled && settled > 4 && settled < 4.1, `the fixture calibrates: ${settled}`);
    return settled;
  };
  /** Pi knows no count for this turn, so the hook leaves the raw history alone. */
  const unmeasured = async (): Promise<void> => {
    const res = await fake.handlers.get("context")!(
      { messages: entries.flatMap((e) => sessionEntryToContextMessages(e as never)) } as never,
      {
        hasUI: false,
        sessionManager: sessionManagerOf(entries, sessionFile),
        getContextUsage: () => ({ tokens: null, contextWindow: 200_000 }),
        model: { provider: "test", id: "test-model" },
      } as never,
    );
    assert.equal(res, undefined);
    await endRequest(fake, { tokens: 70_000 });
  };
  /** A new process on the same session, whose last answer has this count. */
  const restart = async (tokens: number, timestamp = ANSWERED_AT): Promise<void> => {
    await fake.handlers.get("session_shutdown")!({} as never, {} as never);
    const answer = msgEntry("answer", "assistant", "the last answer before the restart");
    const usage = { input: tokens, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: tokens };
    Object.assign(answer["message"] as object, {
      usage,
      timestamp,
      stopReason: "stop",
      provider: "test",
      model: "test-model",
    });
    entries.push(answer);
    await startSession(fake.handlers, entries, sessionFile);
  };
  return { fake, entries, drive, ratio, calibrated, unmeasured, restart, sessionFile, swapped };
}

const textOfFirst = (messages: unknown[] | undefined): unknown =>
  (messages?.[0] as { content?: unknown } | undefined)?.content;

test("adapter: after a restart the same projection goes out again", async () => {
  const { drive, restart, swapped } = await pinnedSession(COMPARABLE_HEAD);
  await restart(25_000);
  const { decision, messages } = await drive(25_000);
  assert.equal(decision.action, "stable");
  assert.equal(textOfFirst(messages), textOfFirst(swapped.messages));
  assert.equal(messages?.length, 4, "the projection, the tail and the new answer");
});

test("adapter: a stored pin that no longer fits is replaced in the same request", async () => {
  const { entries, drive, restart } = await pinnedSession(COMPARABLE_HEAD);
  await restart(25_000);
  entries[3] = msgEntry("e4", "user", `edited ${"y".repeat(81_000)}`);
  // The raw history is about 60,000 tokens, and the window so small that it has to go.
  const { decision, messages, rawTokens } = await drive(25_000, { window: 80_000 });
  assert.equal(decision.tokens, rawTokens);
  assert.equal(messages?.length, 4);
});

test("adapter: after a restart with another model, the old count is not taken for the raw history", async () => {
  const { drive, restart } = await pinnedSession(COMPARABLE_HEAD);
  await restart(25_000);
  const { decision, messages, rawTokens } = await drive(25_000, {
    model: "other-model",
    window: 80_000,
  });
  assert.equal(decision.committed, false);
  assert.equal(decision.tokens, rawTokens);
  assert.equal(messages?.length, 4);
});

for (const isRestarted of [false, true]) {
  test(`adapter: on another branch a pin hides no message, ${isRestarted ? "also after a restart" : "after /tree"}`, async () => {
    const { entries, drive, restart } = await pinnedSession(COMPARABLE_HEAD);
    // The message at the cut reads the same there, at the same place.
    entries[1] = msgEntry("other", "assistant", "said only on this branch");
    entries[3] = msgEntry("same-text", "user", "y".repeat(81_000));
    if (isRestarted) await restart(25_000);
    const { decision, messages } = await drive(25_000);
    assert.equal(decision.committed, false);
    assert.equal(messages, undefined, "the messages themselves go out");
  });
}

for (const isRestarted of [false, true]) {
  test(`adapter: a message that another extension adds does not cost the pin, ${isRestarted ? "also after a restart" : "within one process"}`, async () => {
    const { drive, restart, swapped } = await pinnedSession(COMPARABLE_HEAD);
    if (isRestarted) await restart(25_000);
    const added = [{ role: "user", content: "a reminder", timestamp: 1 }];
    for (const more of [{ added }, {}]) {
      const { decision, messages } = await drive(25_000, more);
      assert.equal(decision.action, "stable");
      assert.equal(textOfFirst(messages), textOfFirst(swapped.messages));
    }
  });
}

test("adapter: after a restart, Pi's count of the same projection is still trusted", async () => {
  const { entries, drive, restart } = await pinnedSession(COMPARABLE_HEAD);
  // Like a screenshot: the estimate takes it for 125,000 tokens, and Pi does not.
  entries.push(msgEntry("image", "user", "i".repeat(500_000)));
  await drive(50_000);
  await restart(50_000);
  const { decision } = await drive(50_000);
  assert.equal(decision.action, "stable");
  assert.equal(decision.tokens, 50_000);
});

for (const [what, ends, timestamp] of [
  // Assembly was off for a request, or the plugin was not there.
  ["a raw request after the cut", "ok", ANSWERED_AT + 1],
  ["the request before the cut, because the next one was aborted", "aborted", ANSWERED_AT],
] as const) {
  test(`adapter: after a restart, the count of ${what} is not taken for one of the projection`, async () => {
    const { drive, restart, swapped } = await pinnedSession(COMPARABLE_HEAD, ends);
    await restart(190_000, timestamp);
    const { decision, messages } = await drive(190_000);
    assert.equal(decision.action, "stable");
    assert.equal(decision.tokensEstimated, true);
    assert.equal(textOfFirst(messages), textOfFirst(swapped.messages));
    // From the first answer on, Pi's count is about this request again.
    assert.equal((await drive(30_000)).decision.tokens, 30_000);
  });
}

test("adapter: a pin is never stored beside the count of another one", async () => {
  const { drive, sessionFile } = await pinnedSession(COMPARABLE_HEAD);
  const db = new DatabaseSync(lcmDbPath(sessionFile));
  const notes = () => db.prepare("SELECT key, value FROM notes ORDER BY key").all();
  const before = notes();
  assert.equal(before.length, 2, "the pin and its count");
  // Like a lock of another process that ends between the two.
  db.exec(
    "CREATE TRIGGER busy BEFORE DELETE ON notes WHEN old.key = 'pi-pin-counted' BEGIN SELECT RAISE(ABORT, 'busy'); END",
  );
  const { messages } = await drive(25_000, {
    model: "other-model",
    window: 80_000,
    ends: "aborted",
  });
  assert.equal(messages?.length, 3, "the request goes out all the same");
  assert.deepEqual(notes(), before);
  db.close();
});

test("adapter: a stored pin without its summary is not used", async () => {
  const { drive, restart, sessionFile } = await pinnedSession(COMPARABLE_HEAD);
  const db = new DatabaseSync(lcmDbPath(sessionFile));
  db.exec("DELETE FROM provenance; DELETE FROM summaries");
  db.close();
  await restart(25_000);
  const { decision, messages } = await drive(25_000);
  assert.equal(decision.committed, false);
  assert.equal(messages, undefined, "the messages themselves go out");
});

test("adapter: a pinned projection is what the reported count is checked against", async () => {
  const { entries, drive } = await pinnedSession();
  const turn = await drive(25_000);
  const { ts, session, ...fields } = turn.decision;
  assert.ok(ts !== undefined && session !== undefined);
  assert.deepEqual(fields, {
    event: "lcm",
    kind: "context-decision",
    action: "stable",
    occupancy: 0.125,
    tokens: 25_000,
    window: 200_000,
    soft: 0.7,
    commit: 0.85,
    committed: true,
  });
  assert.equal(turn.messages?.length, 3, "the pin is re-applied");
  assert.equal(turn.rows.filter((m) => m.kind === "swap-applied").length, 0, "and not re-cut");

  entries.push(msgEntry("e6", "user", "z".repeat(40_000)));
  const grown = await drive(35_000);
  const sample = grown.rows.find((m) => m.kind === "estimate-calibrated");
  assert.ok(sample, "calibration keeps sampling after a projection");
  assert.equal(sample.tokens, 10_000);
  assert.ok(Number(sample.chars) > 40_000 && Number(sample.chars) < 40_100, String(sample.chars));
});

test("adapter: a count far below the pinned projection is still a stale report", async () => {
  const { drive } = await pinnedSession();
  const { decision, rawTokens } = await drive(1_000);
  assert.equal(decision.tokensEstimated, true);
  assert.ok(Number(decision.tokens) > 20_000 && Number(decision.tokens) < 21_000);
  assert.ok(rawTokens > 190_000, "the estimate is the projection's, not the raw history's");
});

test("adapter: a pin whose tail changed falls back to the raw estimate", async () => {
  const { entries, drive } = await pinnedSession();
  entries[3] = msgEntry("e4", "user", `edited ${"y".repeat(81_000)}`);
  const { decision, rows, rawTokens } = await drive(25_000);
  assert.equal(decision.tokens, rawTokens);
  assert.equal(decision.tokensEstimated, true);
  assert.equal(rows.find((m) => m.kind === "swap-blocked")?.reason, "tail-mismatch");
});

test("adapter: a pin cut for another model falls back to the raw estimate", async () => {
  const { drive } = await pinnedSession();
  const { decision, messages, rawTokens } = await drive(25_000, { model: "other-model" });
  assert.equal(decision.committed, false, "the policy drops the pin");
  assert.equal(decision.tokens, rawTokens, "so the number describes what it would send");
  assert.equal(decision.action, "consider-apply");
  assert.equal(messages?.length, 3, "and the raw history does not reach the new model");
});

for (const [change, on] of [
  ["model", { model: "other-model" }],
  ["window", { window: 190_000 }],
] as const) {
  test(`adapter: a new ${change} reads the raw history even when the projection's count looks plausible`, async () => {
    const { drive } = await pinnedSession(COMPARABLE_HEAD);
    const { decision, rawTokens } = await drive(25_000, on);
    assert.ok(25_000 / rawTokens > 0.25, "the stale share does not catch this report");
    assert.equal(decision.committed, false);
    assert.equal(decision.tokens, rawTokens);
    assert.equal(decision.tokensEstimated, true);
  });
}

test("adapter: a provider-stated window keeps the pin and its projection", async () => {
  const { fake, drive } = await pinnedSession();
  await fake.handlers.get("message_end")!(
    {
      message: {
        role: "assistant",
        stopReason: "error",
        errorMessage: "prompt is too long: 213462 tokens > 100000 maximum",
      },
    } as never,
    {} as never,
  );
  const { decision } = await drive(25_000);
  assert.equal(decision.action, "stable");
  assert.equal(decision.tokens, 25_000);
  assert.equal(decision.occupancy, 0.25);
});

test("adapter: dropping a pin leaves the calibration alone", async () => {
  const { entries, drive, ratio, calibrated } = await pinnedSession(COMPARABLE_HEAD);
  const settled = await calibrated();
  entries[3] = msgEntry("e4", "user", `edited ${"y".repeat(81_000)}`);
  const dropped = await drive(28_000);
  assert.equal(dropped.decision.tokens, dropped.rawTokens);
  const raw = await drive(dropped.rawTokens + 5_000);
  const sampled = [...dropped.rows, ...raw.rows].filter((m) => m.kind === "estimate-calibrated");
  assert.deepEqual(sampled, [], "neither turn compares the raw history with the projection");
  assert.equal(ratio(), settled);
});

test("adapter: a cleared pin leaves the calibration alone", async () => {
  const { fake, entries, drive, ratio, calibrated } = await pinnedSession(COMPARABLE_HEAD);
  const settled = await calibrated();
  await fake.commands.get("lcm")!.handler("cockpit", {
    mode: "tui",
    sessionManager: sessionManagerOf(entries),
    getContextUsage: () => undefined,
    model: { provider: "test", id: "test-model" },
    ui: {
      notify: () => {},
      custom: async (
        build: (
          tui: unknown,
          theme: unknown,
          keys: unknown,
          done: () => void,
        ) => { handleInput: (data: string) => void },
      ) => build({ requestRender: () => {} }, {}, undefined, () => {}).handleInput("c"),
    },
  });
  const cleared = await drive(28_000);
  assert.equal(cleared.decision.committed, false, "the fixture clears the pin");
  assert.equal(cleared.decision.tokens, cleared.rawTokens);
  assert.equal(cleared.rows.filter((m) => m.kind === "estimate-calibrated").length, 0);
  assert.equal(ratio(), settled);
});

test("adapter: the first count after a swap is a baseline, however much the turn added", async () => {
  const { entries, drive } = await pinnedSession(COMPARABLE_HEAD);
  entries.push(msgEntry("e6", "user", "z".repeat(300_000)));
  const { decision, rows } = await drive(195_000);
  assert.equal(decision.tokens, 195_000);
  assert.equal(rows.filter((m) => m.kind === "estimate-calibrated").length, 0);
});

test("adapter: a dropped pin's count is no calibration baseline when it exceeds the raw estimate", async () => {
  const { entries, drive } = await pinnedSession(COMPARABLE_HEAD);
  entries[3] = msgEntry("e4", "user", `edited ${"y".repeat(81_000)}`);
  const dropped = await drive(70_000);
  assert.ok(70_000 > dropped.rawTokens);
  assert.equal(dropped.decision.tokens, 70_000, "the higher count is the safe one to read");
  entries.push(msgEntry("e6", "assistant", "z".repeat(4_000)));
  const raw = await drive(111_000);
  assert.equal(raw.rows.filter((m) => m.kind === "estimate-calibrated").length, 0);
  entries.push(msgEntry("e7", "assistant", "z".repeat(4_000)));
  const next = await drive(112_000);
  const sample = next.rows.find((m) => m.kind === "estimate-calibrated");
  assert.equal(sample?.tokens, 1_000, "sampling resumes once two counts describe the raw history");
});

test("adapter: a turn that sends the raw history while a pin stands is not measured as the pin", async () => {
  const { entries, drive, ratio, calibrated, unmeasured } = await pinnedSession(COMPARABLE_HEAD);
  const settled = await calibrated();
  await unmeasured();
  entries.push(msgEntry("e6", "user", "z".repeat(4_000)));
  const { decision, rows } = await drive(70_000);
  assert.equal(decision.action, "stable");
  assertProjectionEstimate(decision);
  assert.equal(rows.filter((m) => m.kind === "estimate-calibrated").length, 0);
  assert.equal(ratio(), settled);
});

for (const ends of ["error", "aborted", "uncounted"] as const) {
  test(`adapter: a dropped pin's count stays foreign when the request ends ${ends}`, async () => {
    const { entries, drive, ratio, calibrated } = await pinnedSession(COMPARABLE_HEAD);
    const settled = await calibrated();
    entries[3] = msgEntry("e4", "user", `edited ${"y".repeat(81_000)}`);
    await drive(28_000, { ends });
    const retry = await drive(28_000);
    assert.equal(retry.decision.tokens, retry.rawTokens);
    assert.equal(retry.decision.tokensEstimated, true);
    assert.equal(retry.rows.filter((m) => m.kind === "estimate-calibrated").length, 0);
    assert.equal(ratio(), settled);
  });
}

/** The kept tail is 81k characters, about 20k estimated tokens. */
function assertProjectionEstimate(decision: Record<string, unknown>): void {
  assert.equal(decision.tokensEstimated, true);
  const tokens = Number(decision.tokens);
  assert.ok(tokens > 20_000 && tokens < 30_000, `the projection's estimate: ${tokens}`);
}

test("adapter: a swap whose request fails retries with the projection and samples nothing", async () => {
  const { entries, drive } = await pinnedSession(COMPARABLE_HEAD, "error");
  const first = await drive(190_000, { ends: "error" });
  entries.push(msgEntry("e6", "assistant", "z".repeat(4_000)));
  const second = await drive(191_000);
  for (const retry of [first, second]) {
    assert.equal(retry.decision.action, "stable");
    assertProjectionEstimate(retry.decision);
    assert.equal(retry.messages?.length, retry === first ? 3 : 4);
    assert.equal(retry.rows.filter((m) => m.kind === "estimate-calibrated").length, 0);
  }
});

test("adapter: a provider that reports no usage does not hold a pinned session at its raw size", async () => {
  const { drive } = await pinnedSession(COMPARABLE_HEAD, "uncounted");
  for (const turn of [1, 2, 3]) {
    const { decision, rows } = await drive(190_000, { ends: "uncounted" });
    assert.equal(decision.action, "stable", `turn ${turn}`);
    assertProjectionEstimate(decision);
    assert.equal(rows.filter((m) => m.kind === "swap-applied").length, 0);
  }
});

test("adapter: a retry's context edit makes Pi count the raw history until the next answer", async () => {
  const { entries, drive } = await pinnedSession(COMPARABLE_HEAD);
  await drive(25_000, { ends: "error" });
  entries.push({ id: "edit", type: "context_edit", targetId: "e5" });
  const retry = await drive(190_000);
  assert.equal(retry.decision.action, "stable");
  assertProjectionEstimate(retry.decision);
  entries.push({
    id: "answer",
    type: "message",
    message: {
      role: "assistant",
      content: "ok",
      provider: "test",
      model: "test-model",
      stopReason: "stop",
      usage: { input: 25_000, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 25_000 },
    },
  });
  const counted = await drive(25_500);
  assert.equal(counted.decision.tokens, 25_500);
  assert.equal("tokensEstimated" in counted.decision, false);
});

/** One session whose model can change between turns, on a history that never compacts. */
async function switchingSession() {
  const fake = makeFakePi();
  mod(fake.pi as never);
  const sessionFile = uniqueSessionFile();
  const entries: FakeEntry[] = [
    msgEntry("e1", "user", "hello there"),
    msgEntry("e2", "assistant", "hi"),
  ];
  const start = (model: string) =>
    fake.handlers.get("session_start")!(
      {} as never,
      { ...makeStartCtx(entries, sessionFile), model: { provider: "test", id: model } } as never,
    );
  const learn = (model: string, charsPerToken: number): void => {
    const writer = new LcmStore(lcmDbPath(sessionFile));
    writer.setModelState(`test/${model}`, { charsPerToken, samples: 4 });
    writer.close();
  };
  await start("model-a");
  const tag = basename(lcmDbPath(sessionFile));
  const turn = async (
    model: string,
    tokens: number,
    end: Parameters<typeof endRequest>[1] = { tokens },
  ) => {
    const mark = metricsMark();
    entries.push(msgEntry(`t${entries.length}`, "assistant", "z".repeat(4_000)));
    await fake.handlers.get("context")!(
      { messages: entries.flatMap((e) => sessionEntryToContextMessages(e as never)) } as never,
      {
        hasUI: false,
        sessionManager: sessionManagerOf(entries, sessionFile),
        getContextUsage: () => ({ tokens, contextWindow: 1_000_000 }),
        model: { provider: "test", id: model },
      } as never,
    );
    await endRequest(fake, end);
    const rows = metricsSince(tag, mark);
    return {
      occupancy: rows.find((m) => m.kind === "context-decision")?.occupancy,
      samples: rows.filter((m) => m.kind === "estimate-calibrated").map((m) => m.tokens),
    };
  };
  const stored = (model: string) => {
    const reader = new LcmStore(lcmDbPath(sessionFile));
    try {
      return reader.getModelState(`test/${model}`);
    } finally {
      reader.close();
    }
  };
  return { fake, entries, sessionFile, start, turn, stored, learn };
}

const OVERFLOW = {
  stopReason: "error",
  errorMessage: "prompt is too long: 213462 tokens > 200000 maximum",
};

test("adapter: a window stated after a switch belongs to the model that refused", async () => {
  const { turn, stored } = await switchingSession();
  await turn("model-a", 100_000);
  await turn("model-b", 100_000, OVERFLOW);
  assert.equal(stored("model-b")?.contextWindow, 200_000);
  assert.equal(stored("model-a")?.contextWindow ?? null, null);
  assert.equal((await turn("model-b", 100_000)).occupancy, 0.5);
  assert.equal((await turn("model-a", 100_000)).occupancy, 0.1, "the first model is not limited");
  assert.equal((await turn("model-b", 100_000)).occupancy, 0.5, "and the correction comes back");
});

test("adapter: each model is calibrated from its own counts", async () => {
  const { turn, stored } = await switchingSession();
  for (const step of [0, 1, 2, 3, 4]) await turn("model-a", 9_000 + step * 1_000);
  const first = stored("model-a");
  assert.equal(first?.samples, 3);
  assert.ok(first.charsPerToken);

  const seen = [];
  for (const step of [0, 1, 2]) {
    seen.push((await turn("model-b", 20_000 + step * 2_000)).samples);
  }
  assert.deepEqual(seen, [[], [], [2_000]], "B's first count is A's, its second is the baseline");
  assert.equal(stored("model-b")?.samples, 1);
  assert.deepEqual(stored("model-a"), first, "A's calibration is untouched");

  await turn("model-a", 26_000);
  await turn("model-a", 27_000);
  await turn("model-a", 28_000);
  assert.equal(stored("model-a")?.samples, 4, "A resumes from its own samples");
  assert.equal(stored("model-a")?.charsPerToken, first.charsPerToken);
});

test("adapter: a session that starts without a shutdown reports no projection", async () => {
  const { fake } = await pinnedSession();
  const sessionFile = uniqueSessionFile();
  const entries = [msgEntry("n1", "user", "a new session")];
  await startSession(fake.handlers, entries, sessionFile);
  const said: string[] = [];
  await fake.commands.get("lcm")!.handler("status", {
    hasUI: true,
    sessionManager: sessionManagerOf(entries, sessionFile),
    getContextUsage: () => undefined,
    model: { provider: "test", id: "test-model" },
    ui: { notify: (text: string) => said.push(text) },
  });
  assert.match(said.join("\n"), /projection: none/);
});

test("adapter: an overflow floor armed on one model does not limit the next", async () => {
  const { fake, entries, sessionFile, turn } = await switchingSession();
  await turn("model-a", 100_000);
  await fake.handlers.get("session_before_compact")!(
    { reason: "overflow", preparation: { tokensBefore: 120_000 }, branchEntries: entries } as never,
    {
      hasUI: false,
      sessionManager: sessionManagerOf(entries, sessionFile),
      model: { provider: "test", id: "model-a" },
    } as never,
  );
  assert.equal((await turn("model-b", 100_000)).occupancy, 0.1);
});

function seedTruncated(sessionFile: string, entryId: string): void {
  const writer = new LcmStore(lcmDbPath(sessionFile));
  try {
    for (const node of writer.allSummaries())
      writer.updateSummaryText(node.id, "[lcm:truncated]\nold", 5);
    writer.insertSummary({
      kind: "leaf",
      text: "[lcm:truncated]\nmechanical",
      tokens: 5,
      depth: 0,
      firstEntryId: entryId,
      lastEntryId: entryId,
      messageIds: [writer.messageByEntryId(entryId)!.id],
    });
  } finally {
    writer.close();
  }
}

test("adapter: a command and a compaction use the ratio of the model they run on", async () => {
  const { fake, entries, sessionFile, start, turn, learn } = await switchingSession();
  learn("model-a", 2);
  learn("model-b", 6);
  await start("model-a");
  await turn("model-a", 10_000);

  const on = async (model: string) => {
    const said: string[] = [];
    let maxTokens: number | undefined;
    const ctx = {
      hasUI: true,
      sessionManager: sessionManagerOf(entries, sessionFile),
      getContextUsage: () => undefined,
      model: { provider: "test", id: model },
      modelRegistry: {
        find: () => ({ provider: "test", id: model }),
        getAvailable: () => [],
        complete: async (_model: unknown, _context: unknown, options: { maxTokens?: number }) => {
          maxTokens ??= options.maxTokens;
          return { content: [{ type: "text", text: "a summary" }], stopReason: "stop" };
        },
      },
      ui: { notify: (text: string) => said.push(text), setWidget: () => {} },
    };
    await fake.commands.get("lcm")!.handler("doctor", ctx);
    await fake.commands.get("lcm")!.handler("diagnose", ctx);
    seedTruncated(sessionFile, entries[0]!.id);
    await fake.commands.get("lcm")!.handler("heal --apply --max-nodes 1", ctx);
    const healTokens = maxTokens;
    maxTokens = undefined;
    entries.push(msgEntry(`c${entries.length}`, "user", `continue ${"q".repeat(400)}`));
    entries.push(msgEntry(`c${entries.length}`, "user", "and again"));
    await fake.handlers.get("session_before_compact")!(
      {
        branchEntries: entries,
        preparation: { firstKeptEntryId: entries.at(-1)!.id, tokensBefore: 5_000 },
      } as never,
      ctx as never,
    );
    const keepRecent = [...said.join("\n").matchAll(/keepRecent: (\d+)/g)].map((m) => m[1]);
    return { keepRecent, healTokens, maxTokens };
  };
  const switched = await on("model-b");
  assert.deepEqual(switched.keepRecent, ["30000", "30000"], "20,000 at 6 characters per token");
  const back = await on("model-a");
  assert.deepEqual(back.keepRecent, ["10000", "10000"], "20,000 at 2 characters per token");
  assert.ok(switched.healTokens && back.healTokens && switched.healTokens > back.healTokens);
  assert.ok(switched.maxTokens && back.maxTokens && switched.maxTokens > back.maxTokens);
});

test("adapter: a resumed session keeps its stored ratio until three new samples replace it", async () => {
  const { start, turn, stored, learn } = await switchingSession();
  learn("model-a", 5.5);
  await start("model-a");
  await turn("model-a", 9_000);
  await turn("model-a", 10_000);
  await turn("model-a", 11_000);
  await turn("model-a", 12_000);
  assert.equal(stored("model-a")?.charsPerToken, 5.5);
  await turn("model-a", 13_000);
  const settled = stored("model-a");
  assert.equal(settled?.samples, 3);
  assert.ok(settled.charsPerToken && settled.charsPerToken < 5);
});

test("adapter: a session resumed on another model does not calibrate it from the old count", async () => {
  const { entries, start, turn } = await switchingSession();
  entries.push({
    id: "counted",
    type: "message",
    message: {
      role: "assistant",
      content: "ok",
      provider: "test",
      model: "model-a",
      stopReason: "stop",
      usage: { input: 10_000, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 10_000 },
    },
  });
  await start("model-b");
  const samples = [];
  for (const tokens of [10_000, 14_000, 15_000]) {
    samples.push((await turn("model-b", tokens)).samples);
  }
  assert.deepEqual(samples, [[], [], [1_000]]);
});

test("adapter: Pi's own estimate on a session's first turn is not a calibration baseline", async () => {
  const { turn } = await switchingSession();
  const samples = [];
  for (const tokens of [3_000, 14_000, 15_000]) {
    samples.push((await turn("model-a", tokens)).samples);
  }
  assert.deepEqual(samples, [[], [], [1_000]]);
});

test("adapter: a branch reached by /tree is not measured by the count of the one it left", async () => {
  const { fake, entries, drive, ratio, calibrated } = await pinnedSession(COMPARABLE_HEAD);
  const settled = await calibrated();
  await fake.handlers.get("session_tree")!(
    { oldLeafId: entries.at(-1)!.id, newLeafId: "e5" } as never,
    { sessionManager: sessionManagerOf(entries) } as never,
  );
  entries.push(msgEntry("b1", "user", "b".repeat(4_000)));
  const arrived = await drive(70_000);
  assertProjectionEstimate(arrived.decision);
  assert.equal(arrived.rows.filter((m) => m.kind === "estimate-calibrated").length, 0);
  entries.push(msgEntry("b2", "assistant", "b".repeat(4_000)));
  const measured = await drive(80_000);
  assert.equal(measured.decision.tokens, 80_000, "the next answer measures the new branch");
  assert.equal(measured.rows.filter((m) => m.kind === "estimate-calibrated").length, 0);
  assert.equal(ratio(), settled);
});
