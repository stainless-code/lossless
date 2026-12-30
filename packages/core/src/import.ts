import { createHash } from "node:crypto";

import {
  EXPORT_VERSION,
  type ExportFileRow,
  type ExportMessageRow,
  type ExportRow,
  type ExportSummaryRow,
} from "./export.ts";
import { FILE_KINDS, isFileKind, type FileDescriptor } from "./files.ts";
import { ingestEntries, type IngestStats } from "./ingest.ts";
import {
  isSummaryQuality,
  normalizeRole,
  TRUNCATED_SUMMARY_PREFIX,
  type LcmStore,
  type SummaryQuality,
} from "./store.ts";

export interface ImportResult {
  messagesInserted: number;
  messagesSkipped: number;
  summariesInserted: number;
  summariesSkipped: number;
  /** Messages of the file that are marked as undone in the store now. */
  undone?: number;
  /** The file does not say which messages were undone, and neither does the host for
   * all of them. So some can look as if nobody had undone them. */
  marksMissing?: true;
  /** Set when the import was refused, with the text naming the reason. The
   * counters say what landed before it was: a refusal ahead of the summary loop
   * writes nothing, and one inside it names the rows that did land. */
  refused?: string;
}

export type ParsedExport = { rows: ExportRow[] } | { error: string };

function isRecord(v: unknown): v is Record<string, unknown> {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}

function str(v: unknown): v is string {
  return typeof v === "string";
}

function num(v: unknown): v is number {
  return typeof v === "number" && Number.isFinite(v);
}

function rowsOf(v: unknown): string[] | undefined {
  return Array.isArray(v) && v.every(str) ? (v as string[]) : undefined;
}

function ordinalsOf(v: unknown): number[] | undefined {
  return Array.isArray(v) && v.every(num) ? (v as number[]) : undefined;
}

/** Read a file written by `/lcm export`: every line is validated before any is
 * used, so a truncated or foreign file is refused without a partial import and
 * the caller can report a line number. */
export function parseExport(text: string): ParsedExport {
  const rows: ExportRow[] = [];
  const lines = text.split("\n");
  const ordinals = new Set<number>();
  for (let i = 0; i < lines.length; i++) {
    const line = (lines[i] ?? "").trim();
    if (line.length === 0) continue;
    const where = `line ${i + 1}`;
    let raw: unknown;
    try {
      raw = JSON.parse(line) as unknown;
    } catch {
      return { error: `${where} is not JSON` };
    }
    if (!isRecord(raw)) return { error: `${where} is not an object` };
    const version = raw["v"];
    if (!num(version) || version !== EXPORT_VERSION) {
      return {
        error: `${where} has version ${JSON.stringify(version)}; this build reads version ${EXPORT_VERSION}`,
      };
    }
    const rowType = raw["rowType"];
    if (rowType === "message") {
      const { entryId, role, text: body, tokens, timestamp, payload, removedAt } = raw;
      if (!str(entryId) || !str(role) || !str(body) || !num(tokens) || !num(timestamp)) {
        return { error: `${where} is a message row missing a field` };
      }
      if (payload !== undefined && !str(payload)) {
        return { error: `${where} has a payload that is not a string` };
      }
      if (removedAt !== undefined && removedAt !== null && !num(removedAt)) {
        return { error: `${where} has a time of an undo that is not a number` };
      }
      rows.push({
        v: EXPORT_VERSION,
        rowType: "message",
        entryId,
        role: normalizeRole(role),
        text: body,
        tokens,
        timestamp,
        ...(payload === undefined ? {} : { payload }),
        ...(removedAt === undefined ? {} : { removedAt }),
      });
      continue;
    }
    if (rowType === "summary") {
      const {
        ordinal,
        kind,
        text: body,
        tokens,
        depth,
        firstEntryId,
        lastEntryId,
        quality: rawQuality,
        messageEntryIds,
        childOrdinals,
      } = raw;
      if (kind !== "leaf" && kind !== "condensed") {
        return { error: `${where} names no summary kind` };
      }
      if (
        !num(ordinal) ||
        !str(body) ||
        !num(tokens) ||
        !num(depth) ||
        !str(firstEntryId) ||
        !str(lastEntryId)
      ) {
        return { error: `${where} is a summary row missing a field` };
      }
      let quality: SummaryQuality | undefined;
      if (rawQuality !== undefined) {
        if (!isSummaryQuality(rawQuality)) {
          return { error: `${where} has an unknown summary quality` };
        }
        quality = rawQuality;
      }
      const messageIds = rowsOf(messageEntryIds);
      const childIds = ordinalsOf(childOrdinals);
      if (!messageIds || !childIds) {
        return { error: `${where} has malformed provenance` };
      }
      if (ordinals.has(ordinal)) return { error: `${where} repeats ordinal ${ordinal}` };
      ordinals.add(ordinal);
      rows.push({
        v: EXPORT_VERSION,
        rowType: "summary",
        ordinal,
        kind,
        text: body,
        tokens,
        depth,
        firstEntryId,
        lastEntryId,
        ...(quality === undefined ? {} : { quality }),
        messageEntryIds: messageIds,
        childOrdinals: childIds,
      });
      continue;
    }
    if (rowType === "file") {
      const { fileId, path, bytes, sha256, kind, preview, entryIds } = raw;
      if (!str(fileId) || !str(path) || !num(bytes) || !str(sha256) || !str(preview)) {
        return { error: `${where} is a file row missing a field` };
      }
      if (!isFileKind(kind)) {
        return {
          error: `${where} has file kind ${JSON.stringify(kind)}; this build reads ${FILE_KINDS.join(", ")}`,
        };
      }
      const entries = rowsOf(entryIds);
      if (!entries) return { error: `${where} has malformed entry ids` };
      rows.push({
        v: EXPORT_VERSION,
        rowType: "file",
        fileId,
        path,
        bytes,
        sha256,
        kind,
        preview,
        entryIds: entries,
      });
      continue;
    }
    return { error: `${where} has an unknown rowType` };
  }
  if (rows.length === 0) return { error: "the file holds no rows" };
  return { rows };
}

function provenanceProblem(rows: readonly ExportRow[]): string | undefined {
  const entries = new Set(
    rows.filter((r): r is ExportMessageRow => r.rowType === "message").map((r) => r.entryId),
  );
  for (const f of rows) {
    if (f.rowType !== "file") continue;
    for (const e of f.entryIds) {
      if (!entries.has(e))
        return `file ${f.fileId} came from entry ${e}, which the file does not hold`;
    }
  }
  const byOrdinal = new Map<number, ExportSummaryRow>();
  for (const r of rows) if (r.rowType === "summary") byOrdinal.set(r.ordinal, r);
  for (const s of byOrdinal.values()) {
    for (const e of s.messageEntryIds) {
      if (!entries.has(e))
        return `summary ${s.ordinal} covers message ${e}, which the file does not hold`;
    }
    for (const c of s.childOrdinals) {
      const child = byOrdinal.get(c);
      if (!child) return `summary ${s.ordinal} names child ${c}, which the file does not hold`;
      if (child.depth >= s.depth) {
        return `summary ${s.ordinal} names child ${c} at depth ${child.depth}, which is not below it`;
      }
    }
  }
  return undefined;
}

const REFUSED = (reason: string): ImportResult => ({
  messagesInserted: 0,
  messagesSkipped: 0,
  summariesInserted: 0,
  summariesSkipped: 0,
  refused: reason,
});

/** A repeated entry id must carry the same text every time. Ingest keeps the
 * first row and skips the rest, so a conflict has no single reading to check
 * a file against. Refuse before any write. */
function duplicateEntryProblem(rows: readonly ExportRow[]): string | undefined {
  const seen = new Map<string, string>();
  for (const r of rows) {
    if (r.rowType !== "message") continue;
    const prev = seen.get(r.entryId);
    if (prev === undefined) {
      seen.set(r.entryId, r.text);
    } else if (prev !== r.text) {
      return `message entry ${r.entryId} repeats with different text`;
    }
  }
  return undefined;
}

/** Runs before any write, so a corrupt file refuses without a partial import.
 * Rows with no linked entries carry nothing to check. The first row wins,
 * which is what ingest keeps when an entry id repeats. */
function fileHashProblem(rows: readonly ExportRow[]): string | undefined {
  const textByEntry = new Map<string, string>();
  for (const r of rows) {
    if (r.rowType !== "message") continue;
    if (!textByEntry.has(r.entryId)) textByEntry.set(r.entryId, r.text);
  }
  for (const f of rows) {
    if (f.rowType !== "file") continue;
    for (const entryId of f.entryIds) {
      const text = textByEntry.get(entryId);
      if (text === undefined) continue;
      if (text.length !== f.bytes) {
        return `file ${f.fileId} claims ${f.bytes} chars but entry ${entryId} holds ${text.length}`;
      }
      const actual = createHash("sha256").update(text).digest("hex");
      if (actual !== f.sha256) {
        return `file ${f.fileId} carries sha256 ${f.sha256} but entry ${entryId} hashes to ${actual}`;
      }
    }
  }
  return undefined;
}

/** A file row links to the stored message for its entry id, and ingest skips an
 * entry id the target already holds. When the target holds different text, the
 * file would link to bytes its hash was not checked against, so refuse before
 * any write and leave the stored row alone. */
function existingEntryProblem(store: LcmStore, rows: readonly ExportRow[]): string | undefined {
  const textByEntry = new Map<string, string>();
  for (const r of rows) {
    if (r.rowType !== "message") continue;
    if (!textByEntry.has(r.entryId)) textByEntry.set(r.entryId, r.text);
  }
  for (const f of rows) {
    if (f.rowType !== "file") continue;
    for (const entryId of f.entryIds) {
      const supplied = textByEntry.get(entryId);
      if (supplied === undefined) continue;
      const existing = store.messageByEntryId(entryId);
      if (existing !== undefined && existing.text !== supplied) {
        return `file ${f.fileId} names entry ${entryId} whose text in this store differs from the file`;
      }
    }
  }
  return undefined;
}

function fileDescriptor(f: ExportFileRow): FileDescriptor {
  return {
    fileId: f.fileId,
    path: f.path,
    bytes: f.bytes,
    sha256: f.sha256,
    kind: f.kind,
    preview: f.preview,
  };
}

/** What the host knows about a message of the file. It is "undone" only when the host
 * proves that, since hiding a message that nobody took back is the worse mistake. */
export type HostSays = "live" | "undone" | "unknown";

/** Mark what was undone. The host knows best, since its history can have gone on after
 * the export. For what it does not know, such as the messages of another session, the
 * file counts, but only for rows that are new here. */
function markUndoneRows(
  store: LcmStore,
  messages: readonly ExportMessageRow[],
  isNew: (entryId: string) => boolean,
  hostSays: (entryId: string) => HostSays,
): Pick<ImportResult, "undone" | "marksMissing"> {
  const live: string[] = [];
  const undone = new Map<number, string[]>();
  let isMissing = false;
  for (const { entryId, removedAt } of messages) {
    const says = hostSays(entryId);
    if (says === "live") live.push(entryId);
    else if (says === "undone" || (typeof removedAt === "number" && isNew(entryId))) {
      const at = removedAt ?? Date.now();
      const group = undone.get(at);
      if (group === undefined) undone.set(at, [entryId]);
      else group.push(entryId);
    } else if (removedAt === undefined && isNew(entryId)) isMissing = true;
  }
  store.setRemoved(live, null);
  for (const [at, entryIds] of undone) store.setRemoved(entryIds, at);
  const marked = new Set(store.entryMarks().flatMap((row) => (row.removed ? [row.entryId] : [])));
  return {
    undone: new Set(messages.map((m) => m.entryId).filter((id) => marked.has(id))).size,
    ...(isMissing ? { marksMissing: true } : {}),
  };
}

/** What the answer of an import says about undone messages, in every host. */
export function undoneNote({ undone = 0, marksMissing }: ImportResult): string {
  const count = undone === 1 ? "1 message is" : `${undone} messages are`;
  if (marksMissing !== true) return undone === 0 ? "" : ` ${count} marked as undone.`;
  const known = undone === 0 ? "" : ` ${count} marked as undone, because this session shows it.`;
  return ` The file does not say which messages were undone, because an older version wrote it.${known} Others can come back as if they had not been undone.`;
}

export function importTranscript(
  store: LcmStore,
  rows: readonly ExportRow[],
  hostSays: (entryId: string) => HostSays = () => "unknown",
): ImportResult {
  // A pass's rows are pending and invisible to every reader, and an import writes
  // committed rows. A parent imported now could name a pending row as its child,
  // which a reap or an abandon would then leave dangling, so refuse instead. The
  // pass can run in another process, where this handle's own run list says
  // nothing, so the store answers for every live run it holds.
  if (store.hasLiveRun()) {
    return REFUSED("a compaction pass is in flight over this store; retry the import");
  }
  const messages = rows.filter((r) => r.rowType === "message");
  const summaries = rows
    .filter((r): r is ExportSummaryRow => r.rowType === "summary")
    .sort((a, b) => a.depth - b.depth || a.ordinal - b.ordinal);

  const problem = provenanceProblem(rows);
  if (problem) return REFUSED(problem);

  const duplicateProblem = duplicateEntryProblem(rows);
  if (duplicateProblem) return REFUSED(duplicateProblem);

  const hashProblem = fileHashProblem(rows);
  if (hashProblem) return REFUSED(hashProblem);

  // The stored-text check and everything it protects share one write
  // transaction. BEGIN IMMEDIATE takes the write lock before the first read,
  // so a second connection cannot insert a same-entry row with different text
  // between the check and the file links; INSERT OR IGNORE then keeps the
  // checked text. Same-process writers cannot interleave this synchronous
  // function in any case.
  const prepared = store.transaction<
    | ImportResult
    | {
        ingested: IngestStats;
        idByEntry: Map<string, number>;
        marks: ReturnType<typeof markUndoneRows>;
      }
  >(() => {
    const clashProblem = existingEntryProblem(store, rows);
    if (clashProblem) return REFUSED(clashProblem);

    const exported = new Set(messages.map((m) => m.entryId));
    const before = store.allMessages();
    const foreign = before.filter((m) => !exported.has(m.entryId));
    if (foreign.length > 0) {
      return REFUSED(
        `this store already holds ${foreign.length} message(s) the file does not name; import into an empty store instead`,
      );
    }

    const ingested = ingestEntries(
      store,
      messages.map((m) => ({
        entryId: m.entryId,
        role: m.role,
        text: m.text,
        timestamp: m.timestamp,
        ...(m.payload === undefined ? {} : { payload: m.payload }),
      })),
    );
    // In the same transaction, so that no reader ever sees them without their marks.
    const held = new Set(before.map((m) => m.entryId));
    const marks = markUndoneRows(store, messages, (id) => !held.has(id), hostSays);
    const idByEntry = new Map(store.allMessages().map((m) => [m.entryId, m.id]));
    for (const f of rows) {
      if (f.rowType !== "file") continue;
      store.insertFile(fileDescriptor(f), f.entryIds[0] ?? "");
      for (const entryId of f.entryIds) {
        const messageId = idByEntry.get(entryId);
        if (messageId !== undefined) store.linkMessageFile(messageId, f.fileId);
      }
    }
    return { ingested, idByEntry, marks };
  });
  if (!("ingested" in prepared)) return prepared;
  const { ingested, idByEntry, marks } = prepared;
  const idByOrdinal = new Map<number, number>();
  let summariesInserted = 0;
  let summariesSkipped = 0;
  for (const s of summaries) {
    const quality =
      s.quality ?? (s.text.startsWith(TRUNCATED_SUMMARY_PREFIX) ? "mechanical" : "clean");
    const inserted = store.insertSummary({
      kind: s.kind,
      text: s.text,
      tokens: s.tokens,
      depth: s.depth,
      firstEntryId: s.firstEntryId,
      lastEntryId: s.lastEntryId,
      quality,
      messageIds: s.messageEntryIds.flatMap((e) => {
        const id = idByEntry.get(e);
        return id === undefined ? [] : [id];
      }),
      childSummaryIds: s.childOrdinals.flatMap((o) => {
        const id = idByOrdinal.get(o);
        return id === undefined ? [] : [id];
      }),
    });
    idByOrdinal.set(s.ordinal, inserted.id);
    if (inserted.created) {
      summariesInserted++;
    } else if (!inserted.own) {
      // The span is held by a run that started after the gate above and is not
      // this store's committed memory, so its row can go away under the row this
      // import would build on it. Refuse rather than adopt an id nothing keeps.
      return {
        messagesInserted: ingested.inserted,
        messagesSkipped: ingested.skipped,
        summariesInserted,
        summariesSkipped,
        refused: "a compaction pass took a span this import needs while it ran; retry the import",
      };
    } else {
      summariesSkipped++;
    }
  }
  return {
    messagesInserted: ingested.inserted,
    messagesSkipped: ingested.skipped,
    summariesInserted,
    summariesSkipped,
    ...marks,
  };
}
