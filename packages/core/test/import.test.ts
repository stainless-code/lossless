import assert from "node:assert/strict";
import { createHash } from "node:crypto";

import { test } from "vite-plus/test";

import {
  EXPORT_VERSION,
  exportTranscript,
  type ExportRow,
  type ExportSummaryRow,
} from "../src/export.ts";
import { type HostSays, importTranscript, parseExport, undoneNote } from "../src/import.ts";
import { ingestEntries } from "../src/ingest.ts";
import { LcmStore, TRUNCATED_SUMMARY_PREFIX } from "../src/store.ts";

function seeded(n = 6): LcmStore {
  const s = new LcmStore(":memory:");
  ingestEntries(
    s,
    Array.from({ length: n }, (_, i) => ({
      entryId: `e${String(i).padStart(2, "0")}`,
      role: (i % 2 === 0 ? "user" : "assistant") as "user" | "assistant",
      text: `message ${i} about the compaction engine ${"filler ".repeat(12)}`,
      timestamp: i,
    })),
  );
  const ids = s.messagesInSpan("e00", "e05").map((m) => m.id);
  const leafA = s.insertSummary({
    kind: "leaf",
    text: "leaf over e00..e02",
    tokens: 40,
    depth: 0,
    firstEntryId: "e00",
    lastEntryId: "e02",
    messageIds: ids.slice(0, 3),
  });
  if (!leafA.created) throw new Error("fixture leaf A collided");
  const leafB = s.insertSummary({
    kind: "leaf",
    text: "leaf over e03..e05",
    tokens: 40,
    depth: 0,
    firstEntryId: "e03",
    lastEntryId: "e05",
    messageIds: ids.slice(3),
  });
  if (!leafB.created) throw new Error("fixture leaf B collided");
  const parent = s.insertSummary({
    kind: "condensed",
    text: "condensed over both leaves",
    tokens: 30,
    depth: 1,
    firstEntryId: "e00",
    lastEntryId: "e05",
    childSummaryIds: [leafA.id, leafB.id],
  });
  if (!parent.created) throw new Error("fixture parent collided");
  return s;
}

function shape(s: LcmStore): Array<{ kind: string; depth: number; covered: string[] }> {
  return s.allSummaries().map((n) => ({
    kind: n.kind,
    depth: n.depth,
    covered: s.messagesByIds(s.coveredMessageIds(n.id)).map((m) => m.entryId),
  }));
}

test("import: an exported store survives the round trip with its provenance", async () => {
  const source = seeded();
  const text = exportTranscript(source).toJSONL();

  const target = new LcmStore(":memory:");
  const parsed = parseExport(text);
  assert.ok("rows" in parsed, "the file this build writes parses");
  const result = importTranscript(target, (parsed as { rows: never[] }).rows);

  assert.equal(result.refused, undefined);
  assert.equal(result.messagesInserted, 6);
  assert.equal(result.summariesInserted, 3);
  assert.deepEqual(
    target.allMessages().map((m) => m.entryId),
    source.allMessages().map((m) => m.entryId),
  );
  assert.deepEqual(shape(target), shape(source), "kind, depth, and covered span all match");
  assert.deepEqual(
    target.frontier("e00", "e05").map((n) => n.text),
    source.frontier("e00", "e05").map((n) => n.text),
  );
  target.close();
  source.close();
});

test("import: a re-import of the same file writes nothing", async () => {
  const source = seeded();
  const rows = (parseExport(exportTranscript(source).toJSONL()) as { rows: never[] }).rows;
  const target = new LcmStore(":memory:");
  importTranscript(target, rows);
  const again = importTranscript(target, rows);
  assert.equal(again.messagesInserted, 0);
  assert.equal(again.messagesSkipped, 6);
  assert.equal(again.summariesInserted, 0);
  assert.equal(again.summariesSkipped, 3);
  target.close();
  source.close();
});

test("import: summary quality round-trips, and a missing field falls back to the text", () => {
  const source = new LcmStore(":memory:");
  ingestEntries(source, [
    { entryId: "e00", role: "user", text: "first", timestamp: 0 },
    { entryId: "e01", role: "assistant", text: "second", timestamp: 1 },
  ]);
  const messageIds = source.messagesInSpan("e00", "e01").map((message) => message.id);
  const leaf = source.insertSummary({
    kind: "leaf",
    text: `${TRUNCATED_SUMMARY_PREFIX}\nmechanical`,
    tokens: 5,
    depth: 0,
    quality: "mechanical",
    firstEntryId: "e00",
    lastEntryId: "e01",
    messageIds,
  }).id;
  source.insertSummary({
    kind: "condensed",
    text: "parent over a mechanical leaf",
    tokens: 6,
    depth: 1,
    quality: "derived",
    firstEntryId: "e00",
    lastEntryId: "e01",
    childSummaryIds: [leaf],
  });
  const parsed = parseExport(exportTranscript(source).toJSONL());
  assert.ok("rows" in parsed);

  const target = new LcmStore(":memory:");
  const result = importTranscript(target, parsed.rows);
  assert.equal(result.refused, undefined);
  assert.deepEqual(
    target.allSummaries().map((node) => [node.id, node.quality]),
    [
      [1, "mechanical"],
      [2, "derived"],
    ],
  );

  const legacy = parsed.rows.map((row) => {
    if (row.rowType !== "summary") return row;
    const copy: ExportSummaryRow = { ...row };
    delete copy.quality;
    return copy;
  });
  const oldTarget = new LcmStore(":memory:");
  const oldResult = importTranscript(oldTarget, legacy);
  assert.equal(oldResult.refused, undefined);
  assert.equal(
    oldTarget.getSummary(1)?.quality,
    "mechanical",
    "a missing quality falls back to the prefix",
  );
  assert.equal(
    oldTarget.getSummary(2)?.quality,
    "clean",
    "a parent without a prefix and without the field defaults clean",
  );
  target.close();
  oldTarget.close();
  source.close();
});

test("import: a malformed line is refused with its number, before anything is written", () => {
  const text = [
    JSON.stringify({
      v: EXPORT_VERSION,
      rowType: "message",
      entryId: "e00",
      role: "user",
      text: "one",
      tokens: 1,
      timestamp: 1,
    }),
    "{not json",
  ].join("\n");
  const parsed = parseExport(text);
  assert.ok("error" in parsed);
  assert.match((parsed as { error: string }).error, /line 2 is not JSON/);
});

test("import: a file without the version header is refused, and so is an empty one", () => {
  const noVersion = parseExport(
    JSON.stringify({
      rowType: "message",
      entryId: "e00",
      role: "user",
      text: "x",
      tokens: 1,
      timestamp: 1,
    }),
  );
  assert.ok("error" in noVersion);
  assert.match((noVersion as { error: string }).error, /version/);
  const empty = parseExport("\n\n");
  assert.ok("error" in empty);
  assert.match((empty as { error: string }).error, /no rows/);
});

test("import: a store holding a different history is refused, not merged", () => {
  const source = seeded();
  const rows = (parseExport(exportTranscript(source).toJSONL()) as { rows: never[] }).rows;
  const target = new LcmStore(":memory:");
  ingestEntries(target, [
    { entryId: "other", role: "user", text: "a different session", timestamp: 1 },
  ]);
  const result = importTranscript(target, rows);
  assert.match(result.refused ?? "", /already holds 1 message/);
  assert.equal(result.messagesInserted, 0);
  assert.equal(target.allSummaries().length, 0, "nothing was written");
  target.close();
  source.close();
});

test("import: provenance naming a child the file does not hold is refused", () => {
  const row = (ordinal: number, children: number[]) =>
    JSON.stringify({
      v: EXPORT_VERSION,
      rowType: "summary",
      ordinal,
      kind: "condensed",
      text: "s",
      tokens: 1,
      depth: 1,
      firstEntryId: "e00",
      lastEntryId: "e01",
      messageEntryIds: [],
      childOrdinals: children,
    });
  const parsed = parseExport(row(0, [7]));
  assert.ok("rows" in parsed);
  const target = new LcmStore(":memory:");
  const result = importTranscript(target, (parsed as { rows: never[] }).rows);
  assert.match(result.refused ?? "", /names child 7/);
  assert.equal(target.allSummaries().length, 0);
  target.close();
});

test("import: a repeated entry id with different text is refused before any write", () => {
  const first = "first body for e00";
  const second = "second body for e00, different";
  const rows: ExportRow[] = [
    {
      v: EXPORT_VERSION,
      rowType: "message",
      entryId: "e00",
      role: "user",
      text: first,
      tokens: 1,
      timestamp: 1,
    },
    {
      v: EXPORT_VERSION,
      rowType: "message",
      entryId: "e00",
      role: "user",
      text: second,
      tokens: 1,
      timestamp: 2,
    },
    {
      v: EXPORT_VERSION,
      rowType: "file",
      fileId: "0123456789abcdef",
      path: "/x/a.txt",
      bytes: second.length,
      sha256: createHash("sha256").update(second).digest("hex"),
      kind: "text",
      preview: "preview",
      entryIds: ["e00"],
    },
  ];
  const target = new LcmStore(":memory:");
  const result = importTranscript(target, rows);
  assert.match(result.refused ?? "", /repeats with different text/);
  assert.equal(target.messageCount(), 0, "the conflicting rows write nothing");
  assert.equal(target.stats().files, 0);
  target.close();
});

test("import: a file row clashing with stored text for the same entry id is refused", () => {
  const stored = "stored body for e00";
  const supplied = "supplied different body for e00";
  const target = new LcmStore(":memory:");
  ingestEntries(target, [{ entryId: "e00", role: "user", text: stored, timestamp: 1 }]);
  const rows: ExportRow[] = [
    {
      v: EXPORT_VERSION,
      rowType: "message",
      entryId: "e00",
      role: "user",
      text: supplied,
      tokens: 1,
      timestamp: 1,
    },
    {
      v: EXPORT_VERSION,
      rowType: "file",
      fileId: "0123456789abcdef",
      path: "/x/a.txt",
      bytes: supplied.length,
      sha256: createHash("sha256").update(supplied).digest("hex"),
      kind: "text",
      preview: "preview",
      entryIds: ["e00"],
    },
  ];
  const result = importTranscript(target, rows);
  assert.match(result.refused ?? "", /differs from the file/);
  assert.equal(target.messageCount(), 1, "the stored row stays alone");
  assert.equal(target.messageByEntryId("e00")?.text, stored, "the stored text is untouched");
  assert.equal(target.stats().files, 0, "the file does not link to the wrong text");
  target.close();
});

test("import: the stored-text check, message inserts, and file links share one transaction", () => {
  const body = "body for e00";
  const rows: ExportRow[] = [
    {
      v: EXPORT_VERSION,
      rowType: "message",
      entryId: "e00",
      role: "user",
      text: body,
      tokens: 1,
      timestamp: 1,
    },
    {
      v: EXPORT_VERSION,
      rowType: "file",
      fileId: "0123456789abcdef",
      path: "/x/a.txt",
      bytes: body.length,
      sha256: createHash("sha256").update(body).digest("hex"),
      kind: "text",
      preview: "preview",
      entryIds: ["e00"],
    },
  ];
  const target = new LcmStore(":memory:");
  // A second connection cannot slip a same-entry row between the check and
  // the links while this handle holds BEGIN IMMEDIATE, so the test records
  // the boundary instead of racing a real second connection.
  const events: string[] = [];
  const runInner = target.transaction.bind(target);
  target.transaction = <T>(fn: () => T): T => {
    events.push("begin");
    try {
      const value = runInner(fn);
      events.push("commit");
      return value;
    } catch (error) {
      events.push("rollback");
      throw error;
    }
  };
  const readRow = target.messageByEntryId.bind(target);
  target.messageByEntryId = (entryId: string) => {
    events.push(`check:${entryId}`);
    return readRow(entryId);
  };
  const linkRow = target.linkMessageFile.bind(target);
  target.linkMessageFile = (messageId: number, fileId: string) => {
    events.push(`link:${messageId}:${fileId}`);
    linkRow(messageId, fileId);
  };

  const result = importTranscript(target, rows);
  assert.equal(result.refused, undefined);
  assert.equal(result.messagesInserted, 1);
  const begin = events.indexOf("begin");
  const commit = events.indexOf("commit");
  assert.ok(
    begin >= 0 && commit > begin,
    `one transaction wraps the import, saw ${events.join(",")}`,
  );
  assert.equal(events.filter((e) => e === "begin").length, 1, "the import commits once");
  const inside = events.slice(begin, commit + 1);
  assert.ok(
    inside.some((e) => e.startsWith("check:")),
    "the stored-text check runs inside the transaction",
  );
  assert.ok(
    inside.some((e) => e.startsWith("link:")),
    "the file links land before the commit",
  );
  assert.ok(
    !events.slice(0, begin).some((e) => e.startsWith("check:") || e.startsWith("link:")),
    "no check or link runs before the transaction",
  );
  assert.ok(
    !events.slice(commit + 1).some((e) => e.startsWith("check:") || e.startsWith("link:")),
    "no check or link runs after the commit",
  );
  target.close();
});

test("import: a role outside the stored four folds on the way in", () => {
  const source = seeded();
  const rows = (
    parseExport(exportTranscript(source).toJSONL()) as {
      rows: { rowType: string; role?: string }[];
    }
  ).rows;
  const first = rows.find((r) => r.rowType === "message");
  if (!first) throw new Error("the round-trip export holds no message row");
  first.role = "branchSummary";

  const target = new LcmStore(":memory:");
  const result = importTranscript(target, rows as never[]);
  assert.equal(result.refused, undefined);
  assert.equal(
    target.allMessages().find((m) => m.entryId === "e00")?.role,
    "custom",
    "a role Pi may emit but the store does not carry folds to custom",
  );
  target.close();
  source.close();
});

/** The rows of a file, as this version writes it or as 0.3.0 did. */
function fileOf(store: LcmStore, writtenBy: "now" | "0.3.0" = "now"): ExportRow[] {
  const lines = exportTranscript(store)
    .toJSONL()
    .split("\n")
    .map((line) => JSON.parse(line) as Record<string, unknown>);
  if (writtenBy === "0.3.0") for (const line of lines) delete line["removedAt"];
  const parsed = parseExport(lines.map((line) => JSON.stringify(line)).join("\n"));
  if ("error" in parsed) throw new Error(parsed.error);
  return parsed.rows;
}

const undoneIn = (store: LcmStore): string[] =>
  store.allMessages().flatMap((m) => (m.removedAt === undefined ? [] : [m.entryId]));
const told = (store: LcmStore): string[] =>
  store.readyFrontier("e00", "e05").map((node) => node.text);

test("import: what was undone stays undone, and no summary tells it", () => {
  const source = seeded();
  source.setRemoved(["e04", "e05"], 77);
  const target = new LcmStore(":memory:");
  const result = importTranscript(target, fileOf(source));
  assert.equal(result.undone, 2);
  assert.equal(result.marksMissing, undefined);
  assert.equal(undoneNote(result), " 2 messages are marked as undone.");
  assert.deepEqual(undoneIn(target), ["e04", "e05"]);
  assert.equal(target.messageByEntryId("e04")?.removedAt, 77);
  assert.deepEqual(told(target), ["leaf over e00..e02"]);
  assert.deepEqual(undoneNote(importTranscript(new LcmStore(":memory:"), fileOf(seeded()))), "");
  source.close();
  target.close();
});

test("import: a file without the marks says so, and nothing is guessed", () => {
  const source = seeded();
  source.setRemoved(["e04", "e05"], 77);
  const rows = fileOf(source, "0.3.0");
  const target = new LcmStore(":memory:");
  const result = importTranscript(target, rows);
  assert.deepEqual([result.undone, result.marksMissing], [0, true]);
  assert.match(
    undoneNote(result),
    /does not say which .* older version wrote it\. Others can come back/,
  );
  assert.deepEqual(undoneIn(target), []);
  target.close();

  // What the host proves counts all the same.
  const says = (id: string): HostSays =>
    id === "e00" ? "unknown" : id > "e03" ? "undone" : "live";
  const other = new LcmStore(":memory:");
  const proven = importTranscript(other, rows, says);
  assert.deepEqual([proven.undone, proven.marksMissing], [2, true]);
  assert.match(
    undoneNote(proven),
    / 2 messages are marked as undone, because this session shows it\./,
  );
  assert.deepEqual(undoneIn(other), ["e04", "e05"]);
  other.close();

  const all = importTranscript(new LcmStore(":memory:"), rows, (id) =>
    id > "e03" ? "undone" : "live",
  );
  assert.equal(all.marksMissing, undefined, "the host knows every message");
  source.close();
});

test("import: the host knows better than the file, which can be from before", () => {
  const source = seeded();
  source.setRemoved(["e00", "e01"], 77);
  const target = new LcmStore(":memory:");
  // Meanwhile `e00` came back, and `e05` was undone.
  importTranscript(target, fileOf(source), (id) =>
    id === "e00" ? "live" : id === "e05" ? "undone" : "unknown",
  );
  assert.deepEqual(undoneIn(target), ["e01", "e05"]);
  // A second time, for rows that are there: the file changes nothing about them.
  target.setRemoved(["e01"], null);
  importTranscript(target, fileOf(source));
  assert.deepEqual(undoneIn(target), ["e05"]);
  source.close();
  target.close();
});

test("import: the count is of messages that are marked now, each one once", () => {
  const source = seeded();
  source.setRemoved(["e04", "e05"], 77);
  const rows = fileOf(source);
  const target = new LcmStore(":memory:");
  const twice = [...rows, rows.find((r) => r.rowType === "message" && r.entryId === "e04")!];
  assert.equal(importTranscript(target, twice).undone, 2);
  assert.equal(importTranscript(target, rows).undone, 2, "the second time as well");
  source.close();
  target.close();
});
