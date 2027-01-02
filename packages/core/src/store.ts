import { randomBytes } from "node:crypto";
import {
  chmodSync,
  closeSync,
  existsSync,
  linkSync,
  mkdirSync,
  openSync,
  readFileSync,
  realpathSync,
  readdirSync,
  renameSync,
  rmSync,
  statSync,
} from "node:fs";
import { dirname, extname, join } from "node:path";
import { DatabaseSync, type StatementSync } from "node:sqlite";

import { estimateTokens } from "./estimate-tokens.ts";
import { isFileKind, type FileDescriptor } from "./files.ts";

export type LcmRole = "user" | "assistant" | "toolResult" | "custom";

/** What a stored summary's text is worth: `clean` came from an unclipped source
 * of clean children, `clipped` lost source before the model saw it, `mechanical`
 * is the deterministic truncate, and `derived` was built from a non-clean source.
 * The value is durable so a failed ancestor stays discoverable after the child
 * that made it stale has been repaired. */
export type SummaryQuality = "clean" | "clipped" | "mechanical" | "derived";

export function isSummaryQuality(value: unknown): value is SummaryQuality {
  switch (value) {
    case "clean":
    case "clipped":
    case "mechanical":
    case "derived":
      return true;
    default:
      return false;
  }
}

/** The level-3 ladder stores this prefix ahead of the mechanical truncate. It is
 * a storage marker, so a store migration can recognise predated rows without
 * running the summarizer. */
export const TRUNCATED_SUMMARY_PREFIX = "[lcm:truncated]";

/** Any role string Pi may emit (custom, branchSummary, bashExecution...) folds to the four stored roles. */
export function normalizeRole(r: string): LcmRole {
  if (r === "user" || r === "assistant" || r === "toolResult") return r;
  return "custom";
}

export interface StoredMessage {
  id: number;
  entryId: string;
  role: LcmRole;
  text: string;
  tokens: number;
  timestamp: number;
  /** JSON of the content blocks, present only when `text` is not a faithful
   * rendering of them (a thinking block, an image, a signature). Absent means
   * the derived text is the whole message. */
  payload?: string;
  /** Set when the entry has left the active branch. The bytes stay; search
   * excludes the row unless a caller asks for it. */
  removedAt?: number;
}

import type { ScannedRow } from "./pattern-scan.ts";

export interface GrepHit {
  entryId: string;
  role: LcmRole;
  text: string;
  /** The entry has left the active branch; its text is retained. */
  removed?: boolean;
  coveringSummaryId?: number;
}

export interface SummaryNode {
  id: number;
  kind: "leaf" | "condensed";
  text: string;
  tokens: number;
  depth: number;
  firstEntryId: string;
  lastEntryId: string;
  createdAt: number;
  quality: SummaryQuality;
  /** A richer sibling text the ladder produced and did not store as primary,
   * so the projection can serve more detail when the budget has room. */
  thoroughText?: string;
  thoroughTokens?: number;
}

/** A summary with everything it tells of, on its way into another store. */
export interface AdoptedSummary extends Omit<SummaryNode, "createdAt" | "thoroughTokens"> {
  readonly messageEntryIds: readonly string[];
  readonly childSummaryIds: number[];
}

export interface EntrySpan {
  firstEntryId: string;
  lastEntryId: string;
}

export interface IntegritySnapshot {
  ftsOk: boolean;
  messageRows: number;
  shapes: Array<{
    id: number;
    kind: "leaf" | "condensed";
    depth: number;
    messages: number;
    children: number;
  }>;
  spans: Array<{
    id: number;
    first: string;
    last: string;
    firstRowid: number | null;
    lastRowid: number | null;
  }>;
  duplicateSpans: Array<{ first: string; last: string; kind: string; count: number }>;
  orphanChildParents: number[];
  deadRuns: Array<{ session: string | null; rows: number[] }>;
  untrackedPending: number[];
  foreignKeyViolations: number;
  schemaVersion: number;
  uncoveredMessages: number;
  /** Full paths, sorted, so doctor can name what a manual drop would remove. */
  orphanSidecars: string[];
}

/** The folder a backup is written in until it is whole. 0.2.0 made a file. */
const BACKUP_COPY = "copy";
const BACKUP_PART = /\.[0-9a-f]{8}\.part(?:-journal)?$/;
const BACKUP_IS_DEAD_MS = 3_600_000;

/** The log and index files whose database is gone, and the parts of backups that
 * nobody has written to for an hour. A store without a session is none of these:
 * no file says so, and the store of another session looks the same. */
function leftoverFiles(dbPath: string): string[] {
  if (dbPath === ":memory:") return [];
  const dir = dirname(dbPath);
  let names: string[];
  try {
    names = readdirSync(dir);
  } catch {
    return [];
  }
  const present = new Set(names);
  const store = `${extname(dbPath)}-`;
  const isLeft = (name: string): boolean => {
    if (BACKUP_PART.test(name)) {
      const path = join(dir, name);
      const part = statSync(path, { throwIfNoEntry: false });
      // Only in a folder: Bun throws for a path that runs through a file.
      const copy = part?.isDirectory()
        ? statSync(join(path, BACKUP_COPY), { throwIfNoEntry: false })
        : undefined;
      const writtenAt = Math.max(part?.mtimeMs ?? 0, copy?.mtimeMs ?? 0);
      return writtenAt < Date.now() - BACKUP_IS_DEAD_MS;
    }
    const isLog = /-(?:wal|shm)$/.test(name) && name.slice(0, -3).endsWith(store);
    return isLog && !present.has(name.slice(0, -4));
  };
  return names
    .filter(isLeft)
    .map((name) => join(dir, name))
    .sort();
}

/** A fresh row, or the row that already owns the span; `existingTokens` comes
 * from that row, so a caller reports the collision, not its intended write.
 * `own` says whether the run that asked may count this row as its own and replace
 * its text: a row it wrote, a committed row, or its own pending row. Another live
 * run's pending row is none of those. */
export type InsertSummaryResult =
  | { id: number; created: true; own: true }
  | {
      id: number;
      created: false;
      own: boolean;
      existingTokens: number;
      /** The colliding row's summary text. A caller whose view cannot read the row
       * still has to answer for the span it was given, and this is that span's
       * summary to reuse. */
      existingText: string;
      foreignLive: boolean;
    };

/** What a caller hands `insertSummary`. `run` stamps the row pending for that run;
 * without it the row is committed memory. */
export type InsertSummaryInput = {
  kind: "leaf" | "condensed";
  text: string;
  tokens: number;
  depth: number;
  firstEntryId: string;
  lastEntryId: string;
  /** Defaults to `clean`: a caller that does not know the provenance quality
   * must not invent a loss the store would then try to repair. */
  quality?: SummaryQuality;
  messageIds?: number[];
  childSummaryIds?: number[];
  fileIds?: string[];
  thoroughText?: string;
  run?: string;
};

/** What a compaction pass needs from the store: the committed memory plus, when
 * the pass reads through `LcmStore.forRun`, the rows of its own run. `LcmStore`
 * satisfies this with the committed-only meaning. */
export interface PassStore extends IngestStore {
  /** The branch range a set of entry ids occupies: the oldest and the newest row
   * the store holds among them, or null when it holds none. Pi's context array
   * is not branch order (it hoists the newest compaction entry to the front),
   * while a span is a row range, so the store, whose rows are appended in
   * branch order, is what decides which end comes first. */
  spanBounds(entryIds: readonly string[]): EntrySpan | null;
  rowsOf(entryIds: readonly string[]): Map<string, number>;
  uncoveredMessagesInSpan(firstEntryId: string, lastEntryId: string): StoredMessage[];
  filesForMessages(ids: readonly number[]): Array<FileDescriptor & { messageId: number }>;
  frontier(firstEntryId: string, lastEntryId: string): SummaryNode[];
  frontierAcross(firstEntryId: string, lastEntryId: string): SummaryNode[];
  getSummary(id: number): SummaryNode | undefined;
  /** Whether a parent over exactly this span exists that counts. There can be only one. */
  hasParentOver(firstEntryId: string, lastEntryId: string): boolean;
  parentSummaryIds(summaryId: number): number[];
  fileIdsForSummaries(ids: readonly number[]): string[];
  /** Stored messages in row order, so a pass can re-read the exact source a
   * leaf's provenance names. */
  messagesByIds(ids: readonly number[]): StoredMessage[];
  insertSummary(s: InsertSummaryInput): InsertSummaryResult;
  /** `quality` is optional so a caller rewriting text it did not derive keeps
   * the stored verdict; a replacement that knows its source passes it. */
  updateSummaryText(id: number, text: string, tokens: number, quality?: SummaryQuality): void;
  setThoroughText(id: number, thoroughText: string): void;
}

/** A node's provenance split into the two child types, each in the order the
 * source ran: messages by row, child summaries by the row their span starts at. */
export interface SummarySources {
  messages: number[];
  summaries: number[];
}

/** Replace a node's text only if it still holds the text the caller read. The
 * rich tier is cleared in the same statement: it described the old source. */
export interface SummaryTextCas {
  id: number;
  expectedText: string;
  expectedTokens: number;
  text: string;
  tokens: number;
  /** The verdict for the new text. A repair always writes `clean`. */
  quality: SummaryQuality;
}

/** The store surface a heal run needs. It is a `PassStore` plus the committed
 * scan and compare-and-swap write that a repair uses, so a heal cannot write
 * through a run view whose pending rows the projection does not serve. */
export interface HealStore extends PassStore {
  /** Committed nodes whose quality is not clean, or whose text carries the
   * mechanical prefix as a fallback for imported and predated rows. */
  taintedSummaries(prefix: string): SummaryNode[];
  summarySources(summaryId: number): SummarySources;
  casUpdateSummaryText(update: SummaryTextCas): boolean;
  /** Mark a clean node stale because a child changed under it. A node already
   * non-clean keeps its verdict: mechanical and clipped are facts about its own
   * text, and derived is already the retry marker. */
  markSummaryDerived(id: number): boolean;
}

export interface IngestStore {
  hasEntry(entryId: string): boolean;
  insertMessage(m: {
    entryId: string;
    role: LcmRole;
    text: string;
    tokens: number;
    timestamp: number;
    payload?: string;
  }): number;
  insertFile(d: FileDescriptor, firstEntryId: string): void;
  linkMessageFile(messageId: number, fileId: string): void;
}

/** Characters of a message the full-text index covers. Storage is verbatim, so
 * this bounds the index and not the row. */
export const FTS_PREFIX_CHARS = 100_000;

/** First published schema: pre-publish development stores were wiped, so every
 * store in the wild starts here and later generations count from this one.
 * Generation 2 adds the summary quality verdict. */
export const SCHEMA_VERSION = 2;

const QUALITY_COLUMN =
  "quality TEXT NOT NULL DEFAULT 'clean' CHECK (quality IN ('clean','clipped','mechanical','derived'))";

/** A store left behind by an older build. A read-only open refuses it rather than
 * migrating it: a search must not rewrite a file it is only reading, and a store
 * that cannot answer this build's statements has to be a reported skip. */
export class StaleStoreError extends Error {
  readonly generation: number;
  constructor(generation: number) {
    super(`store generation ${generation} is older than ${SCHEMA_VERSION}`);
    this.name = "StaleStoreError";
    this.generation = generation;
  }
}

export interface SessionFileRecord {
  path: string;
  /** The folder's identity on its disk when the store was last opened. */
  folder: string | undefined;
}

/** Tells a folder from another one at the same path, such as the empty mount
 * point of a disk that is not mounted. The top folder of a disk has none: it has
 * the same number on every disk, and two disks can take turns in one place. A
 * folder without a time of birth has none either, since its number may be made up.
 * Where the system does not tell it, the time of the last change can stand there:
 * then a folder is never the one it was, and its stores are kept. */
export function folderIdentity(path: string): string | undefined {
  try {
    const real = realpathSync(path);
    const folder = statSync(real, { bigint: true });
    const around = statSync(dirname(real), { bigint: true });
    const isTop = folder.dev !== around.dev || folder.ino === around.ino;
    if (isTop || folder.birthtimeNs === 0n) return undefined;
    return `${folder.ino}:${folder.birthtimeNs}`;
  } catch {
    return undefined;
  }
}

/** The `runs` table on its own, because a run record is transient: when the shape
 * a store holds is not this one, the migration replaces the table rather than
 * trying to read rows the statements cannot name. */
const RUNS_TABLE = `
CREATE TABLE IF NOT EXISTS runs (
  token      TEXT PRIMARY KEY NOT NULL,
  pid        INTEGER NOT NULL,
  session    TEXT,
  started_at INTEGER NOT NULL
);
`;

const SCHEMA = `
CREATE TABLE IF NOT EXISTS messages (
  id         INTEGER PRIMARY KEY AUTOINCREMENT,
  entry_id   TEXT NOT NULL UNIQUE,
  role       TEXT NOT NULL,
  text       TEXT NOT NULL,
  tokens     INTEGER NOT NULL,
  timestamp  INTEGER NOT NULL,
  payload    TEXT,
  removed_at INTEGER
);
CREATE INDEX IF NOT EXISTS idx_messages_entry ON messages(entry_id);
CREATE TABLE IF NOT EXISTS summaries (
  id             INTEGER PRIMARY KEY AUTOINCREMENT,
  kind           TEXT NOT NULL CHECK (kind IN ('leaf','condensed')),
  text           TEXT NOT NULL,
  tokens         INTEGER NOT NULL,
  depth          INTEGER NOT NULL,
  first_entry_id TEXT NOT NULL,
  last_entry_id  TEXT NOT NULL,
  created_at     INTEGER NOT NULL,
  thorough_text       TEXT,
  thorough_tokens     INTEGER,
  ${QUALITY_COLUMN},
  status         TEXT NOT NULL DEFAULT 'committed' CHECK (status IN ('pending','committed')),
  run            TEXT
);
${RUNS_TABLE}
CREATE TABLE IF NOT EXISTS files (
  file_id        TEXT PRIMARY KEY,
  path           TEXT NOT NULL,
  bytes          INTEGER NOT NULL,
  sha256         TEXT NOT NULL,
  kind           TEXT NOT NULL,
  preview        TEXT NOT NULL,
  first_entry_id TEXT NOT NULL,
  created_at     INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS message_files (
  message_id INTEGER NOT NULL REFERENCES messages(id) ON DELETE CASCADE,
  file_id    TEXT NOT NULL REFERENCES files(file_id) ON DELETE CASCADE,
  PRIMARY KEY (message_id, file_id)
);
CREATE TABLE IF NOT EXISTS summary_files (
  summary_id INTEGER NOT NULL REFERENCES summaries(id) ON DELETE CASCADE,
  file_id    TEXT NOT NULL REFERENCES files(file_id) ON DELETE CASCADE,
  PRIMARY KEY (summary_id, file_id)
);
CREATE TABLE IF NOT EXISTS provenance (
  summary_id INTEGER NOT NULL REFERENCES summaries(id) ON DELETE CASCADE,
  child_type TEXT NOT NULL CHECK (child_type IN ('message','summary')),
  child_id   INTEGER NOT NULL,
  PRIMARY KEY (summary_id, child_type, child_id)
);
CREATE INDEX IF NOT EXISTS idx_provenance_child ON provenance(child_type, child_id);
CREATE TABLE IF NOT EXISTS model_state (
  model_key       TEXT PRIMARY KEY,
  chars_per_token REAL,
  samples         INTEGER NOT NULL DEFAULT 0,
  context_window  INTEGER,
  window_source   TEXT,
  updated_at      INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS session_file (
  path   TEXT PRIMARY KEY NOT NULL,
  folder TEXT
);
CREATE TABLE IF NOT EXISTS owner (
  mark TEXT PRIMARY KEY NOT NULL
);
CREATE TABLE IF NOT EXISTS notes (
  key   TEXT PRIMARY KEY NOT NULL,
  value TEXT NOT NULL
);
CREATE VIRTUAL TABLE IF NOT EXISTS messages_fts USING fts5(
  text, entry_id UNINDEXED, content='messages', content_rowid='id'
);
-- The index covers a prefix of the text on purpose: the row keeps all of
-- it, and an FTS5 external-content delete must describe the row that was
-- inserted, so both triggers use the same expression. Old rows were stored
-- pre-sliced below the prefix, so substr is the identity for them.
DROP TRIGGER IF EXISTS messages_ai;
DROP TRIGGER IF EXISTS messages_ad;
CREATE TRIGGER messages_ai AFTER INSERT ON messages BEGIN
  INSERT INTO messages_fts(rowid, text, entry_id)
    VALUES (new.id, substr(new.text, 1, ${FTS_PREFIX_CHARS}), new.entry_id);
END;
CREATE TRIGGER messages_ad AFTER DELETE ON messages BEGIN
  INSERT INTO messages_fts(messages_fts, rowid, text, entry_id)
    VALUES ('delete', old.id, substr(old.text, 1, ${FTS_PREFIX_CHARS}), old.entry_id);
END;
`;

/** One migration step per schema generation. Each step inspects the schema
 * before it writes, so running the set on an already-migrated store is a no-op
 * and a store written before any version was recorded still upgrades. */
function migrate(db: DatabaseSync): void {
  const startedVersion = readVersion(db);
  addColumnIfMissing(db, "messages", "payload", "payload TEXT");
  addColumnIfMissing(db, "messages", "removed_at", "removed_at INTEGER");
  addColumnIfMissing(db, "summaries", "thorough_text", "thorough_text TEXT");
  addColumnIfMissing(db, "summaries", "thorough_tokens", "thorough_tokens INTEGER");
  const addedQuality = addColumnIfMissing(db, "summaries", "quality", QUALITY_COLUMN);
  addColumnIfMissing(
    db,
    "summaries",
    "status",
    "status TEXT NOT NULL DEFAULT 'committed' CHECK (status IN ('pending','committed'))",
  );
  addColumnIfMissing(db, "summaries", "run", "run TEXT");
  addColumnIfMissing(db, "model_state", "context_window", "context_window INTEGER");
  addColumnIfMissing(db, "model_state", "window_source", "window_source TEXT");
  // Only a store from before versions were recorded can hold a pending row from
  // before crash recovery existed: it is dropped rather than recovered.
  if (startedVersion < 1) db.exec("DELETE FROM summaries WHERE status = 'pending'");
  // The quality verdict is derived from text and provenance. A partial migration
  // can add the column and die before the backfill, so version is the durable
  // signal, not `addedQuality`.
  if (addedQuality || startedVersion < 2) backfillSummaryQuality(db);
  if (tableColumns(db, "runs").has("owner")) {
    db.exec("DROP TABLE runs");
    db.exec(RUNS_TABLE);
  }
  db.exec(`PRAGMA user_version = ${SCHEMA_VERSION}`);
}

/** A predated store has no verdicts. The mechanical prefix is the only direct
 * evidence a row carries, and a clean ancestor of a non-clean row is derived
 * even when its own prose looks clean. */
function backfillSummaryQuality(db: DatabaseSync): void {
  db.prepare("UPDATE summaries SET quality = 'mechanical' WHERE substr(text, 1, ?) = ?").run(
    TRUNCATED_SUMMARY_PREFIX.length,
    TRUNCATED_SUMMARY_PREFIX,
  );
  db.exec(`WITH RECURSIVE tainted(id) AS (
    SELECT id FROM summaries WHERE quality <> 'clean'
    UNION
    SELECT p.summary_id FROM provenance p
      JOIN tainted t ON p.child_type = 'summary' AND p.child_id = t.id
  )
  UPDATE summaries SET quality = 'derived'
   WHERE quality = 'clean' AND id IN (SELECT id FROM tainted)`);
}

/** The recorded schema generation, or 0 for a store written before one was. */
function readVersion(db: DatabaseSync): number {
  return Number((db.prepare("PRAGMA user_version").get() as { user_version: number }).user_version);
}

function tableColumns(db: DatabaseSync, table: string): Set<string> {
  const rows = db.prepare("SELECT name FROM pragma_table_info(?)").all(table) as Array<{
    name: string;
  }>;
  return new Set(rows.map((r) => r.name));
}

function addColumnIfMissing(db: DatabaseSync, table: string, column: string, ddl: string): boolean {
  if (tableColumns(db, table).has(column)) return false;
  db.exec(`ALTER TABLE ${table} ADD COLUMN ${ddl}`);
  return true;
}

function createSpanIndex(db: DatabaseSync): void {
  db.exec(CREATE_SPAN_INDEX);
}

/** One covering index for the recall role and time filters. It lives outside
 * `SCHEMA` on purpose: old stores gain it on their next writer open without a
 * generation bump, and a read-only open never needs it because the predicates
 * also run without it. */
const CREATE_ROLE_TIME_INDEX =
  "CREATE INDEX IF NOT EXISTS idx_messages_role_timestamp ON messages(role, timestamp)";

function createRoleTimeIndex(db: DatabaseSync): void {
  db.exec(CREATE_ROLE_TIME_INDEX);
  db.exec(CREATE_REMOVED_INDEX);
}

/** The switch to the write-ahead log is refused at once, whatever `busy_timeout`
 * says, while another process is at a new store. So it is tried again for as long
 * as anything else waits. */
function useWriteAheadLog(db: DatabaseSync): void {
  const until = Date.now() + 5_000;
  for (;;) {
    try {
      db.exec("PRAGMA journal_mode = WAL;");
      return;
    } catch (error) {
      if (!reason(error).includes("locked") || Date.now() > until) throw error;
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 10);
    }
  }
}

/** A transaction that failed and could not be undone. It is still open. */
export class RollbackFailed extends Error {}

function reason(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/** True when a process with this pid exists. `kill(pid, 0)` sends no signal and
 * answers only that: `EPERM` means the process is there and is not ours. */
function processAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "EPERM";
  }
}

/** A run this old has no writer any more, whatever its pid says. A pass takes
 * minutes, and one that is still going when its run is taken away notices. */
const RUN_MAX_AGE_MS = 6 * 60 * 60 * 1000;

/** True while the process that opened a run at `startedAt` is there. A pid alone
 * does not say so: after a restart, in a container almost always, another process
 * has it, and that one started later than the run. */
function writerAlive(pid: number, startedAt: number): boolean {
  if (Date.now() - startedAt > RUN_MAX_AGE_MS) return false;
  if (pid === process.pid) return startedAt >= Math.floor(performance.timeOrigin);
  if (!processAlive(pid)) return false;
  const started = processStart(pid);
  // Linux names the boot time in whole seconds.
  return started === undefined || started <= startedAt + 2_000;
}

/** When a process started, where the system says so without another program. */
function processStart(pid: number): number | undefined {
  try {
    const ticks = readFileSync(`/proc/${pid}/stat`, "utf8").split(") ").at(-1)?.split(" ")[19];
    const boot = /^btime (\d+)$/m.exec(readFileSync("/proc/stat", "utf8"))?.[1];
    const at = (Number(boot) + Number(ticks) / 100) * 1000;
    return Number.isFinite(at) ? at : undefined;
  } catch {
    return undefined;
  }
}

let idSeq = 0;
function uniqueId(): string {
  return `${process.pid.toString(36)}-${Date.now().toString(36)}-${(++idSeq).toString(36)}`;
}

/** What a store knows about a model rather than about a session: the token ratio
 * measured for it against Pi's reported usage, and the context window a provider
 * stated when it refused an over-window request. A null ratio is a measurement that
 * disagree with itself, which is a state the estimator reads as "keep the
 * constant" and the report names. A null window is a model no provider has
 * corrected, which leaves Pi's belief in place. */
export interface ModelState {
  charsPerToken: number | null;
  samples: number;
  contextWindow: number | null;
  windowSource: string | null;
}

export const WINDOW_SOURCE_PROVIDER = "provider-error";

/** Whether the store in this file has a message, without opening all of it. False for a
 * file that is gone or is no store. */
export function hasEntryIn(path: string, entryId: string): boolean {
  if (!existsSync(path)) return false;
  let db: DatabaseSync | undefined;
  try {
    db = new DatabaseSync(path);
    db.exec("PRAGMA query_only = ON;");
    return db.prepare("SELECT 1 FROM messages WHERE entry_id = ?").get(entryId) !== undefined;
  } catch {
    return false;
  } finally {
    db?.close();
  }
}

export class LcmStore {
  private db: DatabaseSync;
  private dbPath: string;
  /** Opened for reading a past session's store: no migration ran, so `generation`
   * is the file's own and a caller may have to skip it. */
  private readOnly = false;
  /** The schema generation this file carries, which read-only opens do not
   * change. A writer holds `SCHEMA_VERSION` by the time its constructor returns. */
  private readonly whole: WholeText;
  readonly generation: number;
  /** True while a `transaction` callback is running, so a reentrant call joins
   * the open transaction instead of nesting one, which SQLite rejects. */
  private inTransaction = false;
  /** Tokens of the runs this handle has open. Two runs can overlap inside one
   * handle, because the blocking path stops waiting for the async pass, so a
   * token names a run and not the handle. Whether a run this handle does not
   * hold is still running is read from the `runs` table, never from here. */
  private liveTokens = new Set<string>();
  private closed = false;
  private reapedInRun = new Map<string, number>();
  /** Leaves of other live runs that a run found where it wanted to store its own.
   * It answers with their text, so its commit keeps them, whatever their run
   * comes to. */
  private claimedByOthers = new Map<string, Array<{ id: number; run: string }>>();
  private stmts: {
    hasEntry: StatementSync;
    insertMessage: StatementSync;
    insertedId: StatementSync;
    insertSummary: StatementSync;
    insertProvenance: StatementSync;
    insertFile: StatementSync;
    linkMessageFile: StatementSync;
    linkSummaryFile: StatementSync;
    allFiles: StatementSync;
    countFiles: StatementSync;
    sumFileBytes: StatementSync;
    summaryShapes: StatementSync;
    summarySpans: StatementSync;
    duplicateSpans: StatementSync;
    uncoveredMessages: StatementSync;
    messagesInSpan: StatementSync;
    uncoveredInSpan: StatementSync;
    spanBounds: StatementSync;
    rowsOf: StatementSync;
    frontier: StatementSync;
    allMessages: StatementSync;
    allSummaries: StatementSync;
    getSummary: StatementSync;
    summarySpanId: StatementSync;
    updateSummaryText: StatementSync;
    deleteSummary: StatementSync;
    deleteWithParents: StatementSync;
    setSummaryThorough: StatementSync;
    coveredMessageIds: StatementSync;
    coveringLeafOf: StatementSync;
    coveringSummaryByEntry: StatementSync;
    messageByEntry: StatementSync;
    countRemoved: StatementSync;
    parentSummaryIds: StatementSync;
    taintedSummaries: StatementSync;
    summarySourceMessages: StatementSync;
    summarySourceChildren: StatementSync;
    casUpdateSummaryText: StatementSync;
    markSummaryDerived: StatementSync;
    countMessages: StatementSync;
    countEntryPrefix: StatementSync;
    countSummaries: StatementSync;
    pageBytes: StatementSync;
    entrySpan: StatementSync;
    coveredSize: StatementSync;
    payloadMessages: StatementSync;
    payloadBytes: StatementSync;
    commitRun: StatementSync;
    commitClaimed: StatementSync;
    abandonRun: StatementSync;
    dropUnresolvable: StatementSync;
    insertRun: StatementSync;
    deleteRun: StatementSync;
    runOwner: StatementSync;
    openRuns: StatementSync;
    getModelState: StatementSync;
    setModelState: StatementSync;
    setModelWindow: StatementSync;
    deletePendingForRun: StatementSync;
    deleteUntrackedPending: StatementSync;
    orphanChildParents: StatementSync;
    pendingIdsForRun: StatementSync;
    untrackedPendingIds: StatementSync;
    dropOrphanChildren: StatementSync;
  };

  constructor(
    dbPath: string,
    opts?: { readOnly?: boolean; queryOnly?: boolean; busyTimeoutMs?: number },
  ) {
    // Two ways to read a store. SQLite refuses a strict read-only open of a WAL
    // database whose shared memory file is gone, which is what a clean exit
    // leaves, so the fallback opens normally and bans writes with `query_only`.
    this.readOnly = opts?.readOnly === true || opts?.queryOnly === true;
    if (!this.readOnly && dbPath !== ":memory:") {
      mkdirSync(dirname(dbPath), { recursive: true, mode: 0o700 });
      // Create the database file owner-only before SQLite opens it. SQLite
      // copies the database's mode onto the WAL and shared-memory files, so a
      // 0644 file here would leave plaintext message text readable by others.
      closeSync(openSync(dbPath, "a", 0o600));
      // `open` leaves the mode of an existing file alone, so repair it.
      chmodSync(dbPath, 0o600);
    }
    // Without this, the normal open of `queryOnly` would create a file that somebody has
    // just deleted.
    if (this.readOnly && dbPath !== ":memory:" && !existsSync(dbPath)) {
      throw new Error(`lcm: there is no store at ${dbPath}`);
    }
    this.dbPath = dbPath;
    this.db = new DatabaseSync(dbPath, opts?.readOnly === true ? { readOnly: true } : {});
    if (opts?.queryOnly === true) this.db.exec("PRAGMA query_only = ON;");
    if (this.readOnly && readVersion(this.db) < SCHEMA_VERSION) {
      const generation = readVersion(this.db);
      this.db.close();
      throw new StaleStoreError(generation);
    }
    if (!this.readOnly) {
      // What meets another connection waits rather than failing at once, and
      // that begins with the next line.
      const busyTimeoutMs = Math.max(0, Math.trunc(opts?.busyTimeoutMs ?? 5000));
      this.db.exec(`PRAGMA busy_timeout = ${busyTimeoutMs};`);
      useWriteAheadLog(this.db);
      this.db.exec("PRAGMA foreign_keys = ON;");
      // In one step: the schema replaces the triggers that feed the search index,
      // and a message another process adds in between would not be found again.
      this.transaction(() => {
        this.db.exec(SCHEMA);
        migrate(this.db);
      });
      // A store whose rows cannot satisfy the span index opens without it
      // rather than losing rows: `/lcm doctor` names the duplicates and
      // `--repair` applies the index after dropping the losers.
      try {
        createSpanIndex(this.db);
      } catch {}
      try {
        createRoleTimeIndex(this.db);
      } catch {}
    }
    this.generation = readVersion(this.db);
    this.whole = wholeText(this.db);
    const { whole } = this;
    const summaryColumns = `s.id, s.kind, ${whole("s.text")}, s.tokens, s.depth, s.first_entry_id, s.last_entry_id, s.created_at, ${whole("s.thorough_text")}, s.thorough_tokens, s.quality`;
    const prep = (sql: string): StatementSync => this.db.prepare(sql);
    // Only plain `?`: before 22.20, `node:sqlite` takes `?1` for a name and finds no
    // place for its value.
    this.stmts = {
      hasEntry: prep("SELECT 1 FROM messages WHERE entry_id = ? LIMIT 1"),
      getModelState: prep(
        "SELECT chars_per_token, samples, context_window, window_source FROM model_state WHERE model_key = ?",
      ),
      setModelState: prep(
        `INSERT INTO model_state (model_key, chars_per_token, samples, updated_at)
				 VALUES (?, ?, ?, ?)
				 ON CONFLICT(model_key) DO UPDATE SET
				   chars_per_token = excluded.chars_per_token,
				   samples = excluded.samples,
				   updated_at = excluded.updated_at`,
      ),
      setModelWindow: prep(
        `INSERT INTO model_state (model_key, context_window, window_source, updated_at)
				 VALUES (?, ?, ?, ?)
				 ON CONFLICT(model_key) DO UPDATE SET
				   context_window = excluded.context_window,
				   window_source = excluded.window_source,
				   updated_at = excluded.updated_at`,
      ),
      insertMessage: prep(
        "INSERT OR IGNORE INTO messages (entry_id, role, text, tokens, timestamp, payload) VALUES (?, ?, ?, ?, ?, ?)",
      ),
      insertedId: prep("SELECT id FROM messages WHERE entry_id = ?"),
      insertSummary: prep(
        "INSERT INTO summaries (kind, text, tokens, depth, first_entry_id, last_entry_id, created_at, thorough_text, thorough_tokens, quality, status, run) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
      ),
      insertProvenance: prep(
        "INSERT OR IGNORE INTO provenance (summary_id, child_type, child_id) VALUES (?, ?, ?)",
      ),
      commitRun: prep(
        "UPDATE summaries SET status = 'committed', run = NULL WHERE run = ? AND status = 'pending'",
      ),
      commitClaimed: prep(
        "UPDATE summaries SET status = 'committed', run = NULL WHERE id = ? AND run = ? AND status = 'pending'",
      ),
      abandonRun: prep("DELETE FROM summaries WHERE run = ? AND status = 'pending'"),
      insertRun: prep("INSERT INTO runs (token, pid, session, started_at) VALUES (?, ?, ?, ?)"),
      deleteRun: prep("DELETE FROM runs WHERE token = ?"),
      runOwner: prep("SELECT pid, started_at FROM runs WHERE token = ?"),
      openRuns: prep("SELECT token, session FROM runs"),
      deletePendingForRun: prep("DELETE FROM summaries WHERE status = 'pending' AND run = ?"),
      deleteUntrackedPending: prep(
        "DELETE FROM summaries WHERE status = 'pending' AND (run IS NULL OR run NOT IN (SELECT token FROM runs))",
      ),
      orphanChildParents: prep(
        `SELECT DISTINCT p.summary_id AS id FROM provenance p JOIN summaries s ON s.id = p.summary_id
          WHERE s.status = 'committed' AND p.child_type = 'summary'
            AND NOT EXISTS (SELECT 1 FROM summaries c WHERE c.id = p.child_id)
          ORDER BY p.summary_id`,
      ),
      pendingIdsForRun: prep(
        "SELECT id FROM summaries WHERE status = 'pending' AND run = ? ORDER BY id",
      ),
      untrackedPendingIds: prep(
        "SELECT id FROM summaries WHERE status = 'pending' AND (run IS NULL OR run NOT IN (SELECT token FROM runs)) ORDER BY id",
      ),
      dropOrphanChildren: prep(
        `DELETE FROM summaries WHERE status = 'committed' AND id IN (
           SELECT p.summary_id FROM provenance p WHERE p.child_type = 'summary'
             AND NOT EXISTS (SELECT 1 FROM summaries c WHERE c.id = p.child_id))`,
      ),
      dropUnresolvable: prep(
        `DELETE FROM summaries WHERE run = ? AND status = 'pending' AND id IN (
           SELECT p.summary_id FROM provenance p WHERE p.child_type = 'summary'
             AND NOT EXISTS (SELECT 1 FROM summaries c WHERE c.id = p.child_id))`,
      ),
      insertFile: prep(
        "INSERT OR IGNORE INTO files (file_id, path, bytes, sha256, kind, preview, first_entry_id, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)",
      ),
      linkMessageFile: prep(
        "INSERT OR IGNORE INTO message_files (message_id, file_id) VALUES (?, ?)",
      ),
      linkSummaryFile: prep(
        "INSERT OR IGNORE INTO summary_files (summary_id, file_id) VALUES (?, ?)",
      ),
      allFiles: prep(
        `SELECT f.file_id, f.path, f.bytes, f.sha256, f.kind, f.preview,
                (SELECT group_concat(m.entry_id, char(31))
                   FROM message_files mf JOIN messages m ON m.id = mf.message_id
                  WHERE mf.file_id = f.file_id) AS entry_ids
           FROM files f ORDER BY f.created_at ASC, f.file_id ASC`,
      ),
      countFiles: prep("SELECT COUNT(*) c FROM files"),
      sumFileBytes: prep("SELECT COALESCE(SUM(bytes), 0) b FROM files"),
      summaryShapes: prep(
        `SELECT s.id, s.kind, s.depth,
                (SELECT COUNT(*) FROM provenance p
                  WHERE p.summary_id = s.id AND p.child_type = 'message') AS messages,
                (SELECT COUNT(*) FROM provenance p
                  WHERE p.summary_id = s.id AND p.child_type = 'summary') AS children
           FROM summaries s WHERE (s.status = 'committed' OR s.run = ?) ORDER BY s.id ASC`,
      ),
      summarySpans: prep(
        `SELECT s.id, s.first_entry_id, s.last_entry_id,
                (SELECT rowid FROM messages WHERE entry_id = s.first_entry_id) AS first_rowid,
                (SELECT rowid FROM messages WHERE entry_id = s.last_entry_id) AS last_rowid
           FROM summaries s WHERE (s.status = 'committed' OR s.run = ?) ORDER BY s.id ASC`,
      ),
      duplicateSpans: prep(
        `SELECT first_entry_id, last_entry_id, kind, COUNT(*) c FROM summaries s
          WHERE (s.status = 'committed' OR s.run = ?)
          GROUP BY first_entry_id, last_entry_id, kind HAVING c > 1 ORDER BY first_entry_id ASC`,
      ),
      uncoveredMessages: prep(
        `SELECT COUNT(*) c FROM messages m WHERE NOT EXISTS (
             SELECT 1 FROM provenance p JOIN summaries s ON s.id = p.summary_id
              WHERE p.child_type = 'message' AND p.child_id = m.id
                AND (s.status = 'committed' OR s.run = ?))`,
      ),
      messagesInSpan: prep(
        `SELECT id, entry_id, role, ${whole("text")}, tokens, timestamp, removed_at FROM messages
         WHERE rowid BETWEEN (SELECT rowid FROM messages WHERE entry_id = ?)
                       AND (SELECT rowid FROM messages WHERE entry_id = ?)
         ORDER BY rowid ASC`,
      ),
      spanBounds: prep(
        `WITH ids(value) AS (SELECT value FROM json_each(?)),
              span(lo, hi) AS (SELECT min(m.rowid), max(m.rowid) FROM messages m
                                WHERE m.entry_id IN (SELECT value FROM ids))
         SELECT (SELECT entry_id FROM messages WHERE rowid = span.lo) AS first,
                (SELECT entry_id FROM messages WHERE rowid = span.hi) AS last
           FROM span`,
      ),
      rowsOf: prep(
        "SELECT entry_id, rowid AS row FROM messages WHERE entry_id IN (SELECT value FROM json_each(?))",
      ),
      uncoveredInSpan: prep(
        `SELECT id, entry_id, role, ${whole("text")}, tokens, timestamp FROM messages m
         WHERE m.rowid BETWEEN (SELECT rowid FROM messages WHERE entry_id = ?)
                         AND (SELECT rowid FROM messages WHERE entry_id = ?)
           AND NOT EXISTS (SELECT 1 FROM provenance p JOIN summaries s ON s.id = p.summary_id
                            WHERE p.child_type = 'message' AND p.child_id = m.id
                              AND (s.status = 'committed' OR s.run = ?)
                              AND s.id NOT IN (${STALE_SUMMARIES}))
           AND m.removed_at IS NULL
         ORDER BY m.rowid ASC`,
      ),
      frontier: prep(
        `SELECT ${summaryColumns},
                (SELECT rowid FROM messages WHERE entry_id = s.first_entry_id) AS first_rowid,
                (SELECT rowid FROM messages WHERE entry_id = s.last_entry_id)  AS last_rowid
           FROM summaries s
          WHERE CASE WHEN ? THEN last_rowid ELSE first_rowid END
                  >= (SELECT rowid FROM messages WHERE entry_id = ?)
            AND CASE WHEN ? THEN first_rowid ELSE last_rowid END
                  <= (SELECT rowid FROM messages WHERE entry_id = ?)
            AND (s.status = 'committed' OR s.run = ?)
            AND s.id NOT IN (${STALE_SUMMARIES})
            AND NOT EXISTS (SELECT 1 FROM provenance p JOIN summaries ps ON ps.id = p.summary_id
                             WHERE p.child_type = 'summary' AND p.child_id = s.id
                               AND (ps.status = 'committed' OR ps.run = ?)
                               AND ps.id NOT IN (${STALE_SUMMARIES}))
          ORDER BY first_rowid ASC, last_rowid DESC, depth DESC, id DESC`,
      ),
      allMessages: prep(
        `SELECT id, entry_id, role, ${whole("text")}, tokens, timestamp, payload, removed_at FROM messages ORDER BY rowid ASC`,
      ),
      allSummaries: prep(
        `SELECT ${summaryColumns} FROM summaries s WHERE (s.status = 'committed' OR s.run = ?) ORDER BY s.id ASC`,
      ),
      getSummary: prep(
        `SELECT ${summaryColumns} FROM summaries s WHERE s.id = ? AND (s.status = 'committed' OR s.run = ?)`,
      ),
      summarySpanId: prep(
        `SELECT id, ${whole("text")}, tokens, status, run FROM summaries WHERE first_entry_id = ? AND last_entry_id = ? AND kind = ?`,
      ),
      updateSummaryText: prep(
        "UPDATE summaries SET text = ?, tokens = ?, quality = COALESCE(?, quality) WHERE id = ?",
      ),
      deleteSummary: prep("DELETE FROM summaries WHERE id = ?"),
      deleteWithParents: prep(
        `WITH RECURSIVE built_on(id) AS (
           SELECT ? UNION
           SELECT p.summary_id FROM built_on
             CROSS JOIN provenance p ON p.child_type = 'summary' AND p.child_id = built_on.id)
         DELETE FROM summaries WHERE id IN (SELECT id FROM built_on)`,
      ),
      setSummaryThorough: prep(
        "UPDATE summaries SET thorough_text = ?, thorough_tokens = ? WHERE id = ?",
      ),
      coveredMessageIds: prep("SELECT child_type, child_id FROM provenance WHERE summary_id = ?"),
      coveringLeafOf: prep(
        `SELECT p.summary_id AS id FROM provenance p JOIN summaries s ON s.id = p.summary_id
          WHERE p.child_type = 'message' AND p.child_id = ?
            AND (s.status = 'committed' OR s.run = ?)
          ORDER BY s.depth ASC, s.id DESC LIMIT 1`,
      ),
      coveringSummaryByEntry: prep(
        `SELECT p.summary_id AS id FROM provenance p
           JOIN summaries s ON s.id = p.summary_id
           JOIN messages m ON m.id = p.child_id
          WHERE p.child_type = 'message' AND m.entry_id = ?
            AND (s.status = 'committed' OR s.run = ?)
          ORDER BY s.depth ASC, s.id DESC LIMIT 1`,
      ),
      messageByEntry: prep(
        `SELECT id, entry_id, role, ${whole("text")}, tokens, timestamp, payload, removed_at FROM messages WHERE entry_id = ?`,
      ),
      countRemoved: prep("SELECT COUNT(*) c FROM messages WHERE removed_at IS NOT NULL"),
      parentSummaryIds: prep(
        "SELECT p.summary_id AS id FROM provenance p JOIN summaries s ON s.id = p.summary_id WHERE p.child_type = 'summary' AND p.child_id = ? AND (s.status = 'committed' OR s.run = ?) ORDER BY p.summary_id ASC",
      ),
      taintedSummaries: prep(
        `SELECT ${summaryColumns}
           FROM summaries s
          WHERE s.status = 'committed'
            AND (s.quality <> 'clean' OR substr(s.text, 1, ?) = ?)
          ORDER BY s.id ASC`,
      ),
      summarySourceMessages: prep(
        `SELECT p.child_id AS id
           FROM provenance p
           LEFT JOIN messages m ON m.id = p.child_id
          WHERE p.summary_id = ? AND p.child_type = 'message'
          ORDER BY (m.rowid IS NULL) ASC, m.rowid ASC, p.child_id ASC`,
      ),
      summarySourceChildren: prep(
        `SELECT p.child_id AS id
           FROM provenance p
           LEFT JOIN summaries c ON c.id = p.child_id
           LEFT JOIN messages m ON m.entry_id = c.first_entry_id
          WHERE p.summary_id = ? AND p.child_type = 'summary'
          ORDER BY (m.rowid IS NULL) ASC, m.rowid ASC, p.child_id ASC`,
      ),
      casUpdateSummaryText: prep(
        `UPDATE summaries
            SET text = ?, tokens = ?, quality = ?, thorough_text = NULL, thorough_tokens = NULL
          WHERE id = ? AND text = ? AND tokens = ? AND status = 'committed'`,
      ),
      markSummaryDerived: prep(
        "UPDATE summaries SET quality = 'derived' WHERE id = ? AND quality = 'clean' AND status = 'committed'",
      ),
      countMessages: prep("SELECT COUNT(*) c FROM messages"),
      countEntryPrefix: prep(
        "SELECT COUNT(*) c FROM messages WHERE entry_id >= ? AND entry_id < ?",
      ),
      payloadMessages: prep("SELECT COUNT(*) c FROM messages WHERE payload IS NOT NULL"),
      payloadBytes: prep("SELECT COALESCE(SUM(length(payload)), 0) b FROM messages"),
      countSummaries: prep(
        "SELECT COUNT(*) c FROM summaries s WHERE (s.status = 'committed' OR s.run = ?)",
      ),
      pageBytes: prep(
        "SELECT (SELECT page_count FROM pragma_page_count()) * (SELECT page_size FROM pragma_page_size()) AS b",
      ),
      entrySpan: prep(
        `SELECT (SELECT entry_id FROM messages ORDER BY rowid ASC LIMIT 1) AS first,
                (SELECT entry_id FROM messages ORDER BY rowid DESC LIMIT 1) AS last`,
      ),
      coveredSize: prep(
        `WITH RECURSIVE cover(summary_id, child_type, child_id) AS (
             SELECT summary_id, child_type, child_id FROM provenance WHERE summary_id = ?
             UNION
             SELECT p.summary_id, p.child_type, p.child_id FROM provenance p
               JOIN cover c ON c.child_type = 'summary' AND c.child_id = p.summary_id)
           SELECT COALESCE(SUM(m.tokens), 0) AS tokens, COUNT(*) AS messages
             FROM cover c JOIN messages m ON c.child_type = 'message' AND m.id = c.child_id`,
      ),
    };
    if (!this.readOnly && dbPath !== ":memory:") {
      for (const path of [dbPath, `${dbPath}-wal`, `${dbPath}-shm`]) {
        if (existsSync(path)) chmodSync(path, 0o600);
      }
    }
  }

  /** Whether somebody has closed this handle. Work that was going on then ends. */
  get isClosed(): boolean {
    return this.closed;
  }

  /** Close the handle: no run of this handle survives it, and the connection is
   * released even when a run could not be abandoned, so a failure here cannot
   * leave a connection and a set of invisible rows behind. */
  close(): void {
    this.closed = true;
    if (this.readOnly) {
      this.db.close();
      return;
    }
    try {
      for (const token of this.liveTokens) this.abandonRun(token);
    } finally {
      this.db.close();
    }
  }

  /** Open a run: rows written with its token are pending until `commitRun`, and
   * the row this writes is what lets another handle tell it from a run whose
   * writer is gone. Reaps what such a run left, which this handle cannot be. */
  openRun(opts: { session?: string } = {}): { token: string; dropped: number } {
    const dropped = this.liveTokens.size === 0 ? this.reapPending() : 0;
    const token = uniqueId();
    this.stmts.insertRun.run(token, process.pid, opts.session ?? null, Date.now());
    this.liveTokens.add(token);
    return { token, dropped };
  }

  /** True while any run is open whose writer is still there, this handle's or
   * another process's, which is what an import has to wait for. */
  hasLiveRun(): boolean {
    return (this.stmts.openRuns.all() as Array<{ token: string }>).some((r) =>
      this.isRunLive(r.token),
    );
  }

  /** When each running pass last got on, of this handle or of another: it began, or it
   * stored a summary. */
  runsGotOnAt(): number[] {
    const runs = this.db
      .prepare(
        `SELECT r.token, max(r.started_at, coalesce(max(s.created_at), 0)) AS at
           FROM runs r LEFT JOIN summaries s ON s.run = r.token AND s.status = 'pending'
          GROUP BY r.token`,
      )
      .all() as Array<{ token: string; at: number }>;
    return runs.filter((run) => this.isRunLive(run.token)).map((run) => Number(run.at));
  }

  /** Commit a run: drop its pending rows whose child no longer resolves, then flip
   * the rest. One transaction, so a reader never sees a half-committed run, and
   * idempotent for a token this handle no longer holds. */
  commitRun(token: string): { committed: number; dropped: number } {
    if (!this.liveTokens.has(token)) return { committed: 0, dropped: 0 };
    const closed = this.transaction(() => {
      if (this.stmts.runOwner.get(token) === undefined) {
        // Another process took this run for a dead one. The messages can have
        // moved since, so nothing of it may be kept.
        return { committed: 0, dropped: Number(this.stmts.abandonRun.run(token).changes) };
      }
      let dropped = this.dropUnresolvable(token);
      dropped += this.reapedInRun.get(token) ?? 0;
      const committed = Number(this.stmts.commitRun.run(token).changes);
      for (const { id, run } of this.claimedByOthers.get(token) ?? []) {
        this.stmts.commitClaimed.run(id, run);
      }
      this.stmts.deleteRun.run(token);
      return { committed, dropped };
    });
    this.liveTokens.delete(token);
    this.reapedInRun.delete(token);
    this.claimedByOthers.delete(token);
    return closed;
  }

  /** Delete a run's pending rows and close it. Idempotent, so a `finally` can call
   * it after a commit has already closed the run. */
  abandonRun(token: string): number {
    if (!this.liveTokens.has(token)) return 0;
    const dropped = this.transaction(() => {
      const removed = Number(this.stmts.abandonRun.run(token).changes);
      const replaced = this.reapedInRun.get(token) ?? 0;
      this.stmts.deleteRun.run(token);
      return removed + replaced;
    });
    this.liveTokens.delete(token);
    this.reapedInRun.delete(token);
    this.claimedByOthers.delete(token);
    return dropped;
  }

  /** A view of this store for one run: the committed memory plus that run's own
   * rows, which is what a pass must read to see its own writes. */
  forRun(token: string): PassStore {
    return new RunView(this, token);
  }

  /** True while the run that wrote a row is still going somewhere, as far as this
   * store can tell. A run this handle holds is live, and one of another handle is
   * live while the process that opened it is. A row whose run has no record at all
   * was written without one, which no open path does, so nothing owns it. */
  private isRunLive(token: string): boolean {
    if (this.liveTokens.has(token)) return true;
    const row = this.stmts.runOwner.get(token) as { pid: number; started_at: number } | undefined;
    return row !== undefined && writerAlive(Number(row.pid), Number(row.started_at));
  }

  /** Delete what a run left behind whose writer is gone, and its record with it.
   * A live owner's rows are never touched, whatever handle asks, which is what
   * makes a second handle safe to open. No reader can see the rows this removes,
   * and each one holds the span it claims. */
  private reapPending(): number {
    return this.transaction(() => {
      let dropped = 0;
      for (const row of this.stmts.openRuns.all() as Array<{ token: string }>) {
        if (this.isRunLive(row.token)) continue;
        dropped += Number(this.stmts.deletePendingForRun.run(row.token).changes);
        this.stmts.deleteRun.run(row.token);
      }
      return dropped + Number(this.stmts.deleteUntrackedPending.run().changes);
    });
  }

  /** Delete this run's pending rows whose child no longer exists, deepest first: a
   * parent that loses a child must not leave a grandparent behind. A child can go
   * away between the frontier read that selected it and this commit. */
  private dropUnresolvable(token: string): number {
    let dropped = 0;
    for (;;) {
      const n = Number(this.stmts.dropUnresolvable.run(token).changes);
      dropped += n;
      if (n === 0) return dropped;
    }
  }

  /** Name the session file this store belongs to. The store's own name is a hash
   * of it, which nothing can turn back into the path. */
  recordSessionFile(path: string): void {
    this.db
      .prepare(
        `INSERT INTO session_file (path, folder) VALUES (?, ?)
           ON CONFLICT(path) DO UPDATE SET folder = excluded.folder`,
      )
      .run(path, folderIdentity(dirname(path)) ?? null);
  }

  /** The session file this store names, or undefined for a store that no version
   * with this record has opened. */
  sessionFile(): SessionFileRecord | undefined {
    if (!tableColumns(this.db, "session_file").has("path")) return undefined;
    const rows = this.db.prepare("SELECT path, folder FROM session_file").all() as Array<{
      path: string;
      folder: string | null;
    }>;
    const [row] = rows;
    return row && rows.length === 1
      ? { path: row.path, folder: row.folder ?? undefined }
      : undefined;
  }

  /** Note a mark of the host that works with this store. A second host adds its own,
   * so a store with one mark belongs to nobody else. */
  addOwner(mark: string): void {
    this.db.prepare("INSERT OR IGNORE INTO owner (mark) VALUES (?)").run(mark);
  }

  owners(): string[] {
    if (!tableColumns(this.db, "owner").has("mark")) return [];
    const rows = this.db.prepare("SELECT mark FROM owner").all() as Array<{ mark: string }>;
    return rows.map((row) => row.mark);
  }

  /** What an adapter has to know about its session after a restart, too. */
  note(key: string): string | undefined {
    const row = this.db.prepare("SELECT value FROM notes WHERE key = ?").get(key) as
      | { value: string }
      | undefined;
    return row?.value;
  }

  setNote(key: string, value: string | null): void {
    if (value === null) this.db.prepare("DELETE FROM notes WHERE key = ?").run(key);
    else this.db.prepare("INSERT OR REPLACE INTO notes (key, value) VALUES (?, ?)").run(key, value);
  }

  hasEntry(entryId: string): boolean {
    return this.stmts.hasEntry.get(entryId) !== undefined;
  }

  insertMessage(m: {
    entryId: string;
    role: LcmRole;
    text: string;
    tokens: number;
    timestamp: number;
    payload?: string;
  }): number {
    this.stmts.insertMessage.run(
      m.entryId,
      m.role,
      m.text,
      m.tokens,
      m.timestamp,
      m.payload ?? null,
    );
    const row = this.stmts.insertedId.get(m.entryId) as { id: number } | undefined;
    return row?.id ?? -1;
  }

  /** Whether a caller has a transaction open. What fails inside it is undone only when
   * that caller fails as well. */
  get isInTransaction(): boolean {
    return this.inTransaction;
  }

  /** One write transaction around a group of statements, so a compaction is
   * atomic: the node row, its provenance rows and its file links either all
   * land or none do. `node:sqlite` ships no transaction helper, so the
   * statements are explicit. A reentrant call joins the open transaction: the
   * caller that opened it owns the commit, so an inner throw rolls the whole
   * group back rather than leaving a half-applied write. */
  transaction<T>(fn: () => T): T {
    if (this.inTransaction) return fn();
    this.db.exec("BEGIN IMMEDIATE");
    this.inTransaction = true;
    try {
      const value = fn();
      this.db.exec("COMMIT");
      return value;
    } catch (error) {
      try {
        this.db.exec("ROLLBACK");
      } catch (rollbackError) {
        // On a full disk SQLite has undone it by itself.
        if (reason(rollbackError).includes("no transaction is active")) throw error;
        throw new RollbackFailed(
          `lcm: rollback failed after ${reason(error)}: ${reason(rollbackError)}`,
          {
            cause: error,
          },
        );
      }
      throw error;
    } finally {
      this.inTransaction = false;
    }
  }

  insertSummary(s: InsertSummaryInput): InsertSummaryResult {
    const status = s.run === undefined ? "committed" : "pending";
    return this.transaction(() => {
      if (s.run !== undefined && this.stmts.runOwner.get(s.run) === undefined) {
        throw new Error("lcm: this pass was taken for a dead one, so it stores nothing more");
      }
      let id: number;
      try {
        id = Number(
          this.stmts.insertSummary.run(
            s.kind,
            s.text,
            s.tokens,
            s.depth,
            s.firstEntryId,
            s.lastEntryId,
            Date.now(),
            s.thoroughText ?? null,
            s.thoroughText === undefined ? null : estimateTokens(s.thoroughText),
            s.quality ?? "clean",
            status,
            s.run ?? null,
          ).lastInsertRowid,
        );
      } catch {
        const existing = this.stmts.summarySpanId.get(s.firstEntryId, s.lastEntryId, s.kind) as
          | { id: number; text: string; tokens: number; status: string; run: string | null }
          | undefined;
        if (!existing) throw new Error("lcm: insertSummary failed and no existing row found");
        if (existing.status === "pending" && !this.isRunLive(String(existing.run))) {
          this.stmts.deleteSummary.run(Number(existing.id));
          if (s.run !== undefined) {
            this.reapedInRun.set(s.run, (this.reapedInRun.get(s.run) ?? 0) + 1);
          }
          return this.insertSummary(s);
        }
        // Its messages have changed: some were taken back. It counts for nothing, and
        // it would keep the new one out for good. Everything built on it goes with it.
        // Without this link in between, a parent would no longer be known to tell
        // about those messages, and count again. Its other children take its place.
        if (existing.status === "committed" && this.isStale(Number(existing.id))) {
          this.stmts.deleteWithParents.run(Number(existing.id));
          return this.insertSummary(s);
        }
        const own =
          existing.status === "committed" || (s.run !== undefined && existing.run === s.run);
        const foreignLive = !own && existing.status === "pending";
        if (foreignLive && s.run !== undefined && s.kind === "leaf") {
          const claimed = this.claimedByOthers.get(s.run) ?? [];
          claimed.push({ id: Number(existing.id), run: String(existing.run) });
          this.claimedByOthers.set(s.run, claimed);
        }
        return {
          id: Number(existing.id),
          created: false,
          own,
          existingTokens: Number(existing.tokens),
          existingText: textOf(existing.text),
          foreignLive,
        };
      }
      for (const mid of s.messageIds ?? []) this.stmts.insertProvenance.run(id, "message", mid);
      for (const sid of s.childSummaryIds ?? [])
        this.stmts.insertProvenance.run(id, "summary", sid);
      for (const fid of s.fileIds ?? []) this.stmts.linkSummaryFile.run(id, fid);
      return { id, created: true, own: true };
    });
  }

  /** Take over summaries of another store that holds the same messages. They keep their
   * ids, because the conversation that both share names them by it. Only a store
   * without summaries of its own can do that, again as often as the other one has more. */
  adoptSummaries(adopted: readonly AdoptedSummary[]): void {
    this.transaction(() => {
      const texts = new Map(adopted.map((one) => [one.id, one.text]));
      const held = new Set(this.allSummaries().map((node) => node.id));
      const hasOwn = this.allSummaries().some((node) => texts.get(node.id) !== node.text);
      if (hasOwn || this.hasLiveRun()) {
        throw new Error("lcm: a store with summaries of its own cannot adopt others");
      }
      const rows = this.rowsOf(adopted.flatMap((one) => one.messageEntryIds));
      const ids = new Set(adopted.map((one) => one.id));
      for (const one of adopted.toSorted((a, b) => a.id - b.id)) {
        if (held.has(one.id)) continue;
        const messageIds = one.messageEntryIds.map((entryId) => rows.get(entryId));
        const isWhole =
          messageIds.every((id) => id !== undefined) &&
          one.childSummaryIds.every((id) => ids.has(id));
        if (!isWhole) throw new Error(`lcm: summary #${one.id} tells of something that is missing`);
        this.reserveSummaryIds(one.id - 1);
        const { id } = this.insertSummary({
          kind: one.kind,
          text: one.text,
          tokens: one.tokens,
          depth: one.depth,
          firstEntryId: one.firstEntryId,
          lastEntryId: one.lastEntryId,
          quality: one.quality,
          ...(one.thoroughText === undefined ? {} : { thoroughText: one.thoroughText }),
          messageIds: messageIds.filter((row) => row !== undefined),
          childSummaryIds: one.childSummaryIds,
          fileIds: [
            ...new Set([
              ...this.fileIdsForMessages(messageIds.filter((row) => row !== undefined)),
              ...this.fileIdsForSummaries(one.childSummaryIds),
            ]),
          ],
        });
        if (id !== one.id) throw new Error(`lcm: summary #${one.id} could not keep its id`);
      }
    });
  }

  /** The highest id that was ever given out or kept free, also when that summary is gone. */
  lastSummaryId(): number {
    const row = this.db
      .prepare("SELECT seq FROM sqlite_sequence WHERE name = 'summaries'")
      .get() as { seq: number } | undefined;
    return Number(row?.seq ?? 0);
  }

  /** From now on, a new summary gets a higher id than this one. */
  reserveSummaryIds(last: number): void {
    this.transaction(() => {
      this.db
        .prepare(
          "INSERT INTO sqlite_sequence (name, seq) SELECT 'summaries', 0 WHERE NOT EXISTS (SELECT 1 FROM sqlite_sequence WHERE name = 'summaries')",
        )
        .run();
      this.db
        .prepare("UPDATE sqlite_sequence SET seq = max(seq, ?) WHERE name = 'summaries'")
        .run(last);
    });
  }

  insertFile(d: FileDescriptor, firstEntryId: string): void {
    this.stmts.insertFile.run(
      d.fileId,
      d.path,
      d.bytes,
      d.sha256,
      d.kind,
      d.preview,
      firstEntryId,
      Date.now(),
    );
  }

  linkMessageFile(messageId: number, fileId: string): void {
    this.stmts.linkMessageFile.run(messageId, fileId);
  }

  filesForMessages(ids: readonly number[]): Array<FileDescriptor & { messageId: number }> {
    if (ids.length === 0) return [];
    const rows = this.db
      .prepare(
        `SELECT f.file_id, f.path, f.bytes, f.sha256, f.kind, f.preview, mf.message_id AS message_id
           FROM message_files mf JOIN files f ON f.file_id = mf.file_id
          WHERE mf.message_id IN (${ids.map(() => "?").join(",")}) ORDER BY mf.message_id ASC`,
      )
      .all(...ids) as Array<Record<string, unknown>>;
    return rows.map((r) => ({ ...rToFile(r), messageId: Number(r.message_id) }));
  }

  fileIdsForMessages(ids: readonly number[]): string[] {
    if (ids.length === 0) return [];
    const rows = this.db
      .prepare(
        `SELECT DISTINCT file_id FROM message_files WHERE message_id IN (${ids.map(() => "?").join(",")})`,
      )
      .all(...ids) as Array<{ file_id: string }>;
    return rows.map((r) => String(r.file_id));
  }

  fileIdsForSummaries(ids: readonly number[]): string[] {
    if (ids.length === 0) return [];
    const rows = this.db
      .prepare(
        `SELECT DISTINCT file_id FROM summary_files WHERE summary_id IN (${ids.map(() => "?").join(",")}) ORDER BY file_id ASC`,
      )
      .all(...ids) as Array<{ file_id: string }>;
    return rows.map((r) => String(r.file_id));
  }

  filesForSummaries(ids: readonly number[]): FileDescriptor[] {
    if (ids.length === 0) return [];
    const rows = this.db
      .prepare(
        `SELECT DISTINCT f.file_id, f.path, f.bytes, f.sha256, f.kind, f.preview
           FROM summary_files sf JOIN files f ON f.file_id = sf.file_id
          WHERE sf.summary_id IN (${ids.map(() => "?").join(",")}) ORDER BY f.path ASC`,
      )
      .all(...ids) as Array<Record<string, unknown>>;
    return rows.map(rToFile);
  }

  /** The text a file was described from, or undefined when no message holds it. */
  fileBody(fileId: string): string | undefined {
    const row = this.db
      .prepare(
        `SELECT ${this.whole("m.text")} FROM message_files mf JOIN messages m ON m.id = mf.message_id
          WHERE mf.file_id = ? LIMIT 1`,
      )
      .get(fileId) as { text: string } | undefined;
    return row === undefined ? undefined : textOf(row.text);
  }

  allFiles(): Array<FileDescriptor & { entryIds: string[] }> {
    const rows = this.stmts.allFiles.all() as Array<Record<string, unknown>>;
    return rows.map((r) => ({
      ...rToFile(r),
      entryIds:
        typeof r.entry_ids === "string" && r.entry_ids.length > 0
          ? r.entry_ids.split("\u001f")
          : [],
    }));
  }

  /** Replace a node's text in place: the span, provenance, and created_at stay.
   * A caller that knows the new text's verdict passes it; a caller that does not
   * leaves the stored verdict alone. */
  updateSummaryText(id: number, text: string, tokens: number, quality?: SummaryQuality): void {
    this.stmts.updateSummaryText.run(text, tokens, quality ?? null, id);
  }

  setThoroughText(id: number, thoroughText: string): void {
    this.stmts.setSummaryThorough.run(thoroughText, estimateTokens(thoroughText), id);
  }

  messagesInSpan(firstEntryId: string, lastEntryId: string): StoredMessage[] {
    const rows = this.stmts.messagesInSpan.all(firstEntryId, lastEntryId) as Array<
      Record<string, unknown>
    >;
    return rows.map(rToMessage);
  }

  spanBounds(entryIds: readonly string[]): { firstEntryId: string; lastEntryId: string } | null {
    const row = this.stmts.spanBounds.get(JSON.stringify(entryIds)) as
      | { first: string | null; last: string | null }
      | undefined;
    if (!row?.first || !row.last) return null;
    return { firstEntryId: row.first, lastEntryId: row.last };
  }

  /** The row of every entry the store holds. Rows are appended in branch order. */
  rowsOf(entryIds: readonly string[]): Map<string, number> {
    const rows = this.stmts.rowsOf.all(JSON.stringify(entryIds)) as Array<{
      entry_id: string;
      row: number;
    }>;
    return new Map(rows.map((r) => [String(r.entry_id), Number(r.row)]));
  }

  /** Put the rows of these entries in the given order, for a host whose events
   * do not arrive in the order of its session. A row the list does not name
   * stays behind the one it follows. A summary is dropped when the messages under
   * it no longer lie together the way it read them. Null while a pass is live:
   * it holds on to the rows it started with. */
  arrange(entryIds: readonly string[]): { moved: number; dropped: number } | null {
    if (this.unsettled(entryIds) === null) return { moved: 0, dropped: 0 };
    // Everything is read again under the write lock: another process can have
    // moved the rows since, or opened a run that has read them.
    return this.transaction(() => {
      const found = this.unsettled(entryIds);
      if (found === null) return { moved: 0, dropped: 0 };
      if (this.hasLiveRun()) return null;
      // A pass taken for a dead one can still be going. Without its record it
      // stores nothing more, so no summary names a row that has moved.
      this.reapPending();
      return this.moveRows(found);
    });
  }

  /** The first of these entries that is not behind all others before it, with the
   * ones after it, or null when all are in order. `start` is the last row that
   * stays. */
  private unsettled(entryIds: readonly string[]): { start: number; entryIds: string[] } | null {
    const rows = this.rowsOf(entryIds);
    const listed = entryIds.filter((entryId) => rows.has(entryId));
    let settled = listed.length;
    let lowest = Number.POSITIVE_INFINITY;
    for (let i = listed.length - 1; i >= 0; i--) {
      const row = rows.get(listed[i]!)!;
      if (row > lowest) settled = i;
      lowest = Math.min(lowest, row);
    }
    if (settled === listed.length) return null;
    return {
      start: settled === 0 ? 0 : rows.get(listed[settled - 1]!)!,
      entryIds: listed.slice(settled),
    };
  }

  private moveRows({ start, entryIds }: { start: number; entryIds: readonly string[] }): {
    moved: number;
    dropped: number;
  } {
    const before = (
      this.db.prepare("SELECT id, entry_id FROM messages ORDER BY id").all() as Array<{
        id: number;
        entry_id: string;
      }>
    ).map((r) => ({ id: Number(r.id), entryId: String(r.entry_id) }));
    const unsettled = new Set(entryIds);
    const after = before.filter((r) => r.id <= start);
    const groups = new Map<string, typeof before>();
    let group = after;
    for (const row of before) {
      if (row.id <= start) continue;
      if (unsettled.has(row.entryId)) groups.set(row.entryId, (group = []));
      group.push(row);
    }
    for (const entryId of unsettled) after.push(...groups.get(entryId)!);

    const rankBefore = new Map(before.map((r, rank) => [r.id, rank]));
    const shift = new Map(after.map((r, rank) => [r.id, rank - rankBefore.get(r.id)!]));
    const torn = (
      this.db.prepare("SELECT id FROM summaries").all() as Array<{ id: number }>
    ).filter(
      (s) => new Set(this.coveredMessageIds(Number(s.id)).map((id) => shift.get(id))).size > 1,
    );
    const moves = after.flatMap((r, rank) =>
      r.id === before[rank]!.id ? [] : [{ from: r.id, to: before[rank]!.id }],
    );
    for (const { id } of torn) this.stmts.deleteSummary.run(id);
    this.renumber(moves);
    return { moved: moves.length, dropped: torn.length };
  }

  /** Give messages new row ids, in every table that names one. The ids pass
   * through negative numbers, because the new one can still be taken. */
  private renumber(moves: ReadonlyArray<{ from: number; to: number }>): void {
    this.db.exec("PRAGMA defer_foreign_keys = ON");
    this.db.exec("CREATE TEMP TABLE moves (old INTEGER PRIMARY KEY, new INTEGER NOT NULL)");
    const insert = this.db.prepare("INSERT INTO moves (old, new) VALUES (?, ?)");
    for (const { from, to } of moves) insert.run(from, to);
    const indexed = `SELECT %s id, substr(text, 1, ${FTS_PREFIX_CHARS}), entry_id FROM messages`;
    this.db.exec(
      `INSERT INTO messages_fts(messages_fts, rowid, text, entry_id)
         ${indexed.replace("%s", "'delete',")} WHERE id IN (SELECT old FROM moves)`,
    );
    for (const [table, column, where] of [
      ["messages", "id", ""],
      ["message_files", "message_id", ""],
      ["provenance", "child_id", " AND child_type = 'message'"],
    ] as const) {
      this.db.exec(
        `UPDATE ${table} SET ${column} = -(SELECT new FROM moves WHERE old = ${column})
          WHERE ${column} IN (SELECT old FROM moves)${where}`,
      );
      this.db.exec(`UPDATE ${table} SET ${column} = -${column} WHERE ${column} < 0`);
    }
    this.db.exec(
      `INSERT INTO messages_fts(rowid, text, entry_id)
         ${indexed.replace("%s", "")} WHERE id IN (SELECT new FROM moves)`,
    );
    this.db.exec("DROP TABLE moves");
  }

  uncoveredMessagesInSpan(
    firstEntryId: string,
    lastEntryId: string,
    run?: string,
  ): StoredMessage[] {
    const rows = this.stmts.uncoveredInSpan.all(firstEntryId, lastEntryId, run ?? null) as Array<
      Record<string, unknown>
    >;
    return rows.map(rToMessage);
  }

  private isStale(summaryId: number): boolean {
    const row = this.db.prepare(`SELECT ? IN (${STALE_SUMMARIES}) AS stale`).get(summaryId) as {
      stale: number;
    };
    return row.stale === 1;
  }

  /** The top-level summaries of a span, oldest first: no summary's child, and none
   * inside the span of an earlier one that has all its messages too. One that holds
   * a message of its own stays, wherever it lies. Two passes side by side, and
   * versions up to 0.1.6, can write a summary around another one. */
  frontier(firstEntryId: string, lastEntryId: string, run?: string): SummaryNode[] {
    return this.topLevel(firstEntryId, lastEntryId, { run, reachIn: false, reachOut: false });
  }

  /** The frontier with the summaries that reach across an end of the span. A host
   * can cut inside of a summary, and no other one holds the messages before the
   * cut. */
  frontierAcross(firstEntryId: string, lastEntryId: string, run?: string): SummaryNode[] {
    return this.topLevel(firstEntryId, lastEntryId, { run, reachIn: true, reachOut: true });
  }

  /** The summaries that can stand for this span in a request. One that starts
   * before the span belongs to it, because the host's compaction can cut through a
   * summary, and no pass summarizes the rest of it a second time. One that ends
   * after the span holds messages that are still sent as they are. */
  readyFrontier(firstEntryId: string, lastEntryId: string): SummaryNode[] {
    return this.topLevel(firstEntryId, lastEntryId, { reachIn: true, reachOut: false });
  }

  private topLevel(
    firstEntryId: string,
    lastEntryId: string,
    { run, reachIn, reachOut }: { run?: string | undefined; reachIn: boolean; reachOut: boolean },
  ): SummaryNode[] {
    const rows = this.stmts.frontier.all(
      reachIn ? 1 : 0,
      firstEntryId,
      reachOut ? 1 : 0,
      lastEntryId,
      run ?? null,
      run ?? null,
    ) as Array<Record<string, unknown>>;
    const out: SummaryNode[] = [];
    let coveredTo = -1;
    // Read only when a span lies inside another one, which is rare.
    let held: Set<number> | undefined;
    for (const r of rows) {
      const node = rToSummary(r);
      if (Number(r.last_rowid) <= coveredTo) {
        held ??= new Set(out.flatMap((kept) => this.coveredMessageIds(kept.id)));
        if (this.coveredMessageIds(node.id).every((id) => held!.has(id))) continue;
      }
      out.push(node);
      coveredTo = Math.max(coveredTo, Number(r.last_rowid));
      if (held) for (const id of this.coveredMessageIds(node.id)) held.add(id);
    }
    return out;
  }

  hasParentOver(firstEntryId: string, lastEntryId: string, run?: string): boolean {
    const row = this.stmts.summarySpanId.get(firstEntryId, lastEntryId, "condensed") as
      | { id: number; status: string; run: string | null }
      | undefined;
    if (row === undefined) return false;
    // An outdated one makes room for the new one. See `insertSummary`.
    return row.status === "committed" ? !this.isStale(Number(row.id)) : row.run === run;
  }

  /** For each message row that these summaries hold, the place of the first one
   * that does. A span says less: a summary can lie around a message it does not
   * hold. */
  holders(nodes: readonly SummaryNode[]): Map<number, number> {
    const places = new Map<number, number>();
    for (const [place, node] of nodes.entries()) {
      for (const row of this.coveredMessageIds(node.id)) {
        if (!places.has(row)) places.set(row, place);
      }
    }
    return places;
  }

  grep(pattern: string, opts?: RecallFilter & { limit?: number; offset?: number }): GrepHit[] {
    if (opts?.role !== undefined && !isLcmRole(opts.role)) return [];
    const { sql, args } = grepSql(pattern, opts ?? {}, this.whole);
    const rows = this.db
      .prepare(sql)
      .all(...args, opts?.limit ?? 20, Math.max(0, opts?.offset ?? 0)) as Array<{
      id: number;
      entry_id: string;
      role: string;
      text: string;
      removed_at: number | null;
    }>;
    return rows.map((r) => {
      const leaf = this.stmts.coveringLeafOf.get(r.id, null) as { id: number } | undefined;
      return {
        entryId: r.entry_id,
        role: normalizeRole(r.role),
        text: textOf(r.text),
        ...(r.removed_at == null ? {} : { removed: true }),
        coveringSummaryId: leaf ? Number(leaf.id) : undefined,
      };
    });
  }

  grepCount(pattern: string, opts?: RecallFilter): number | undefined {
    if (opts?.role !== undefined && !isLcmRole(opts.role)) return 0;
    try {
      const { sql, args } = grepCountSql(pattern, opts ?? {});
      const row = this.db.prepare(sql).get(...args) as { c: number } | undefined;
      if (!row) return undefined;
      return Number(row.c);
    } catch {
      return undefined;
    }
  }

  /** These rows, whole, in the order given. */
  *rowsById(ids: readonly number[]): Generator<ScannedRow> {
    const page = this.db.prepare(
      `SELECT m.id, m.entry_id, m.role, ${this.whole("m.text")}, m.removed_at
         FROM json_each(?) j CROSS JOIN messages m ON m.id = j.value ORDER BY j.key`,
    );
    for (let at = 0; at < ids.length;) {
      // The first ones are often enough.
      const count = at === 0 ? FIRST_MATCHES : 10 * FIRST_MATCHES;
      const rows = page.all(JSON.stringify(ids.slice(at, at + count))) as unknown as MessageRow[];
      yield* rows.map(rToScanned);
      at += count;
    }
  }

  /** The message whose tool calls a result belongs to: the last one in front of it
   * that is no result itself. */
  callerOf(entryId: string): StoredMessage | undefined {
    const row = this.db
      .prepare(
        `SELECT entry_id FROM messages
          WHERE rowid < (SELECT rowid FROM messages WHERE entry_id = ?) AND role <> 'toolResult'
          ORDER BY rowid DESC LIMIT 1`,
      )
      .get(entryId) as { entry_id: string } | undefined;
    return row === undefined ? undefined : this.messageByEntryId(String(row.entry_id));
  }

  /** The row of every match. Undefined for a pattern that FTS5 rejects. */
  grepIds(pattern: string, opts?: RecallFilter): Set<number> | undefined {
    const extra = recallPredicates(opts ?? {});
    try {
      const rows = this.db
        .prepare(`SELECT m.id ${MATCHING_ROWS}${extra.sql}`)
        .all(pattern, ...extra.args) as Array<{ id: number }>;
      return new Set(rows.map((row) => Number(row.id)));
    } catch {
      return undefined;
    }
  }

  /** How often each message has a word, by row. A beginning of words counts once in a
   * message: to add up all the words behind it can take longer than the search. */
  wordCounts(word: IndexWord): Map<number, number> {
    if (word.isBeginning) {
      const rows = this.db
        .prepare("SELECT rowid id FROM messages_fts WHERE messages_fts MATCH ?")
        .all(beginningOf(word)) as Array<{ id: number }>;
      return new Map(rows.map(({ id }) => [Number(id), 1]));
    }
    // It lies in the temporary schema, and `query_only` refuses that one as well.
    const { query_only: isFixed } = this.db.prepare("PRAGMA query_only").get() as {
      query_only: number;
    };
    if (isFixed === 1) this.db.exec("PRAGMA query_only = OFF");
    try {
      this.db.exec(WORDS_OF("messages_fts", "message_words"));
    } finally {
      if (isFixed === 1) this.db.exec("PRAGMA query_only = ON");
    }
    const rows = this.db
      .prepare("SELECT doc id, count(*) n FROM temp.message_words WHERE term = ? GROUP BY doc")
      .all(word.word) as Array<{ id: number; n: number }>;
    return new Map(rows.map(({ id, n }) => [Number(id), Number(n)]));
  }

  /** The length of each of these messages, in words of the index. */
  wordLengths(ids: readonly number[]): Map<number, number> {
    const rows = this.db
      .prepare(
        "SELECT d.id, d.sz FROM json_each(?) j CROSS JOIN messages_fts_docsize d ON d.id = j.value",
      )
      .all(JSON.stringify(ids)) as Array<{ id: number; sz: Uint8Array }>;
    return new Map(rows.map(({ id, sz }) => [Number(id), wordCount(sz)]));
  }

  /** The date to go on from when a search read the rows backwards down to one of them:
   * the latest of those it did not reach, since the dates need not follow the rows.
   * Undefined when nothing is left, or when that date takes in all rows again. */
  dateOfUnread(lastRowId: number, opts?: RecallFilter): number | undefined {
    const { sql, args } = recallPredicates(opts ?? {});
    const row = this.db
      .prepare(
        `SELECT max(CASE WHEN m.rowid < ? THEN m.timestamp END) AS unread,
                max(CASE WHEN m.rowid >= ? THEN m.timestamp END) AS done
           FROM messages m WHERE 1${sql}`,
      )
      .get(lastRowId, lastRowId, ...args) as { unread: number | null; done: number | null };
    const { unread, done } = row;
    return unread !== null && done !== null && done > unread ? Number(unread) : undefined;
  }

  /** The rows behind one row, or in front of it and backwards. */
  messagePage(
    fromRowId: number,
    limit: number,
    opts?: RecallFilter,
    direction: "forward" | "back" = "forward",
  ): ScannedRow[] {
    if (opts?.role !== undefined && !isLcmRole(opts.role)) return [];
    const { sql, args } = messagePageSql(fromRowId, limit, opts ?? {}, direction, this.whole);
    const rows = this.db.prepare(sql).all(...args) as unknown as MessageRow[];
    return rows.map(rToScanned);
  }

  coveringSummaryId(entryId: string): number | undefined {
    const row = this.stmts.coveringSummaryByEntry.get(entryId, null) as { id: number } | undefined;
    return row === undefined ? undefined : Number(row.id);
  }

  messageByEntryId(entryId: string): StoredMessage | undefined {
    const row = this.stmts.messageByEntry.get(entryId);
    return row ? rToMessage(row as Record<string, unknown>) : undefined;
  }

  parentSummaryIds(summaryId: number, run?: string): number[] {
    return (this.stmts.parentSummaryIds.all(summaryId, run ?? null) as Array<{ id: number }>).map(
      (r) => Number(r.id),
    );
  }

  /** In conversation order: a pass stores leaves as they are answered, so ids
   * do not follow it. */
  childSummaryIds(summaryId: number): number[] {
    return (this.stmts.summarySourceChildren.all(summaryId) as Array<{ id: number }>).map((r) =>
      Number(r.id),
    );
  }

  taintedSummaries(prefix: string): SummaryNode[] {
    const rows = this.stmts.taintedSummaries.all(prefix.length, prefix) as Array<
      Record<string, unknown>
    >;
    return rows.map(rToSummary);
  }

  summarySources(summaryId: number): SummarySources {
    return {
      messages: (this.stmts.summarySourceMessages.all(summaryId) as Array<{ id: number }>).map(
        (r) => Number(r.id),
      ),
      summaries: this.childSummaryIds(summaryId),
    };
  }

  /** One statement, so the text and its token count move together and a row
   * another writer changed is reported as not updated rather than overwritten. */
  casUpdateSummaryText(update: SummaryTextCas): boolean {
    const changes = Number(
      this.stmts.casUpdateSummaryText.run(
        update.text,
        update.tokens,
        update.quality,
        update.id,
        update.expectedText,
        update.expectedTokens,
      ).changes,
    );
    return changes > 0;
  }

  /** A clean node whose child changed becomes `derived`; a node that already
   * carries a stronger verdict keeps it. Returns true when this call wrote. */
  markSummaryDerived(id: number): boolean {
    return Number(this.stmts.markSummaryDerived.run(id).changes) > 0;
  }

  getSummary(id: number, run?: string): SummaryNode | undefined {
    const row = this.stmts.getSummary.get(id, run ?? null);
    return row ? rToSummary(row) : undefined;
  }

  /** Bounded by a visited set, so a corrupt cycle cannot recurse forever. */
  coveredMessageIds(summaryId: number, seen: Set<number> = new Set()): number[] {
    if (seen.has(summaryId)) return [];
    seen.add(summaryId);
    const rows = this.stmts.coveredMessageIds.all(summaryId) as Array<{
      child_type: string;
      child_id: number;
    }>;
    const out: number[] = [];
    for (const r of rows) {
      if (r.child_type === "message") out.push(r.child_id);
      else out.push(...this.coveredMessageIds(r.child_id, seen));
    }
    return out;
  }

  integritySnapshot(): IntegritySnapshot {
    let ftsOk = true;
    // Structural damage is the one signal an external-content FTS5 table
    // reports: counts and rowid scans read the content table instead.
    try {
      this.db.exec("INSERT INTO messages_fts(messages_fts) VALUES('integrity-check')");
    } catch {
      ftsOk = false;
    }
    const num = (v: unknown): number => Number(v);
    const nullable = (v: unknown): number | null => (v == null ? null : Number(v));
    const shapes = this.stmts.summaryShapes.all(null) as Array<Record<string, unknown>>;
    const spans = this.stmts.summarySpans.all(null) as Array<Record<string, unknown>>;
    const duplicates = this.stmts.duplicateSpans.all(null) as Array<Record<string, unknown>>;
    return {
      ftsOk,
      messageRows: this.messageCount(),
      shapes: shapes.map((r) => ({
        id: num(r.id),
        kind: r.kind === "condensed" ? "condensed" : "leaf",
        depth: num(r.depth),
        messages: num(r.messages),
        children: num(r.children),
      })),
      spans: spans.map((r) => ({
        id: num(r.id),
        first: String(r.first_entry_id),
        last: String(r.last_entry_id),
        firstRowid: nullable(r.first_rowid),
        lastRowid: nullable(r.last_rowid),
      })),
      duplicateSpans: duplicates.map((r) => ({
        first: String(r.first_entry_id),
        last: String(r.last_entry_id),
        kind: String(r.kind),
        count: num(r.c),
      })),
      orphanChildParents: (this.stmts.orphanChildParents.all() as Array<{ id: number }>).map((r) =>
        num(r.id),
      ),
      deadRuns: (
        this.stmts.openRuns.all() as Array<{
          token: string;
          session: string | null;
        }>
      )
        .filter((r) => !this.isRunLive(r.token))
        .map((r) => ({
          session: r.session,
          rows: (this.stmts.pendingIdsForRun.all(r.token) as Array<{ id: number }>).map((x) =>
            num(x.id),
          ),
        })),
      untrackedPending: (this.stmts.untrackedPendingIds.all() as Array<{ id: number }>).map((r) =>
        num(r.id),
      ),
      foreignKeyViolations: this.db.prepare("PRAGMA foreign_key_check").all().length,
      schemaVersion: readVersion(this.db),
      uncoveredMessages: num((this.stmts.uncoveredMessages.get(null) as { c: number }).c),
      orphanSidecars: leftoverFiles(this.dbPath),
    };
  }

  /** Restore the full-text index. The schema is re-applied first, because a
   * dropped virtual table cannot be rebuilt, only recreated, and the DDL that
   * knows how is the schema itself. Everything in it is `IF NOT EXISTS` apart
   * from the two triggers, which are dropped and recreated on purpose. */
  rebuildFts(): void {
    this.db.exec(SCHEMA);
    this.db.exec("INSERT INTO messages_fts(messages_fts) VALUES('rebuild')");
  }

  deleteOrphanSpans(): number {
    const result = this.db
      .prepare(
        `DELETE FROM summaries WHERE status = 'committed' AND (
           (SELECT COUNT(*) FROM messages WHERE entry_id = summaries.first_entry_id) = 0
        OR (SELECT COUNT(*) FROM messages WHERE entry_id = summaries.last_entry_id) = 0)`,
      )
      .run();
    return Number(result.changes);
  }

  deleteOrphanChildren(): number {
    let dropped = 0;
    for (;;) {
      const n = Number(this.stmts.dropOrphanChildren.run().changes);
      dropped += n;
      if (n === 0) return dropped;
    }
  }

  reapDeadRuns(): number {
    return this.reapPending();
  }

  /** When one span is claimed twice, the row that carries provenance wins over
   * one that cannot be expanded, and the newest wins between equals. */
  dedupeSpans(): number {
    const result = this.db
      .prepare(
        `DELETE FROM summaries WHERE id NOT IN (
           SELECT id FROM (
             SELECT s.id,
                    ROW_NUMBER() OVER (
                      PARTITION BY s.first_entry_id, s.last_entry_id, s.kind
                      ORDER BY (SELECT COUNT(*) FROM provenance p WHERE p.summary_id = s.id) DESC,
                               s.id DESC) AS rn
               FROM summaries s WHERE s.status = 'committed'
           ) WHERE rn = 1) AND status = 'committed'`,
      )
      .run();
    createSpanIndex(this.db);
    return Number(result.changes);
  }

  /** Mark entries that left the active branch, or clear the mark when a
   * navigation brings them back. Returns the rows the call actually changed, so
   * a metric can tell a real change from a no-op reconciliation. */
  setRemoved(entryIds: readonly string[], removedAt: number | null): number {
    if (entryIds.length === 0) return 0;
    // As one value, since SQLite takes only 32,766 of them.
    const result = this.db
      .prepare(
        `UPDATE messages SET removed_at = ? WHERE (removed_at IS NULL) = (? IS NOT NULL)
            AND entry_id IN (SELECT value FROM json_each(?))`,
      )
      .run(removedAt, removedAt, JSON.stringify(entryIds));
    return Number(result.changes);
  }

  /** Every entry in row order, and whether it is marked as removed. */
  entryMarks(): Array<{ entryId: string; removed: boolean }> {
    const rows = this.db
      .prepare("SELECT entry_id, removed_at IS NOT NULL AS removed FROM messages ORDER BY id")
      .all() as Array<{ entry_id: string; removed: number }>;
    return rows.map((row) => ({ entryId: String(row.entry_id), removed: row.removed === 1 }));
  }

  /** Correct the time of stored messages. Older versions gave a message the time at
   * which it was stored. */
  setTimestamps(entries: ReadonlyArray<{ entryId: string; timestamp: number }>): number {
    const result = this.db
      .prepare(
        `UPDATE messages SET timestamp = e.at
           FROM (SELECT value ->> 0 AS id, value ->> 1 AS at FROM json_each(?)) e
          WHERE messages.entry_id = e.id AND messages.timestamp <> e.at`,
      )
      .run(JSON.stringify(entries.map((entry) => [entry.entryId, entry.timestamp])));
    return Number(result.changes);
  }

  removedMessageCount(): number {
    return Number((this.stmts.countRemoved.get() as { c: number }).c);
  }

  messagesByIds(ids: readonly number[]): StoredMessage[] {
    if (ids.length === 0) return [];
    const rows = this.db
      .prepare(
        `SELECT id, entry_id, role, ${this.whole("text")}, tokens, timestamp, payload, removed_at FROM messages WHERE id IN (SELECT value FROM json_each(?)) ORDER BY rowid ASC`,
      )
      .all(JSON.stringify(ids));
    return rows.map(rToMessage);
  }

  allMessages(): StoredMessage[] {
    const rows = this.stmts.allMessages.all();
    return rows.map(rToMessage);
  }

  entrySpan(): { first: string; last: string } | undefined {
    const row = this.stmts.entrySpan.get() as { first: string | null; last: string | null };
    return row.first === null || row.last === null
      ? undefined
      : { first: row.first, last: row.last };
  }

  coveredSize(summaryId: number): { tokens: number; messages: number } {
    const row = this.stmts.coveredSize.get(summaryId) as { tokens: number; messages: number };
    return { tokens: Number(row.tokens), messages: Number(row.messages) };
  }

  allSummaries(): SummaryNode[] {
    const rows = this.stmts.allSummaries.all(null);
    return rows.map(rToSummary);
  }

  messageCount(): number {
    return Number((this.stmts.countMessages.get() as { c: number }).c);
  }

  /** Number of stored messages whose entry id starts with `prefix`. Used by
   * status reporting to count a family of rows (for example compaction marks
   * and summaries) without scanning the table. */
  entryCountWithPrefix(prefix: string): number {
    return Number((this.stmts.countEntryPrefix.get(prefix, `${prefix}\uffff`) as { c: number }).c);
  }

  /** A complete copy, as of now. The database file alone is not one: while another
   * connection reads, the newest messages are only in the log beside it. */
  backup(backupPath: string): void {
    mkdirSync(dirname(backupPath), { recursive: true, mode: 0o700 });
    const refuseTaken = (): void => {
      const taken = statSync(backupPath, { throwIfNoEntry: false });
      if (taken?.isDirectory()) throw new Error(`there is a folder at ${backupPath}; name a file`);
      if ((taken?.size ?? 0) > 0) {
        throw new Error(`there is a file at ${backupPath} already; name another one or delete it`);
      }
    };
    refuseTaken();
    // In a folder of its own until it is whole, so that a backup that is killed never
    // looks like one, and two at once do not write into one file. SQLite makes the
    // file itself, readable for others, and Apple's refuses one that is there. So the
    // folder is what keeps it private.
    const part = `${backupPath}.${randomBytes(4).toString("hex")}.part`;
    mkdirSync(part, { mode: 0o700 });
    try {
      const copy = join(part, BACKUP_COPY);
      this.db.prepare("VACUUM INTO ?").run(copy);
      chmodSync(copy, 0o600);
      try {
        linkSync(copy, backupPath);
      } catch {
        // The name is taken by now, or the file system knows no links.
        refuseTaken();
        renameSync(copy, backupPath);
      }
    } finally {
      rmSync(part, { recursive: true, force: true });
    }
  }

  /** The calibration recorded for a model. `undefined` is a model nothing has
   * sampled; a null ratio is one whose samples disagreed, which the caller reads
   * as "keep the constant" rather than "no data". */
  getModelState(modelKey: string): ModelState | undefined {
    const row = this.stmts.getModelState.get(modelKey) as
      | {
          chars_per_token: number | null;
          samples: number;
          context_window: number | null;
          window_source: string | null;
        }
      | undefined;
    if (!row) return undefined;
    return {
      charsPerToken: row.chars_per_token === null ? null : Number(row.chars_per_token),
      samples: Number(row.samples),
      contextWindow: row.context_window === null ? null : Number(row.context_window),
      windowSource: row.window_source,
    };
  }

  setModelState(modelKey: string, state: Pick<ModelState, "charsPerToken" | "samples">): void {
    this.stmts.setModelState.run(modelKey, state.charsPerToken, state.samples, Date.now());
  }

  /** Records the window a provider stated. Its own statement rather than part of
   * `setModelState`, because the two are learned at different moments: a later
   * calibration must not clear a window, and a window must not touch samples. */
  setModelWindow(modelKey: string, contextWindow: number, source: string): void {
    this.stmts.setModelWindow.run(modelKey, contextWindow, source, Date.now());
  }

  stats(): {
    messages: number;
    summaries: number;
    dbBytes: number;
    payloadMessages: number;
    payloadBytes: number;
    files: number;
    fileBytes: number;
    removedMessages: number;
  } {
    const m = this.stmts.countMessages.get() as { c: number };
    const s = this.stmts.countSummaries.get(null) as { c: number };
    const b = this.stmts.pageBytes.get() as { b: number };
    const p = this.stmts.payloadMessages.get() as { c: number };
    const pb = this.stmts.payloadBytes.get() as { b: number };
    const f = this.stmts.countFiles.get() as { c: number };
    const fb = this.stmts.sumFileBytes.get() as { b: number };
    return {
      messages: m.c,
      summaries: s.c,
      dbBytes: Number(b.b),
      payloadMessages: p.c,
      payloadBytes: Number(pb.b),
      files: f.c,
      fileBytes: Number(fb.b),
      removedMessages: this.removedMessageCount(),
    };
  }
}

class RunView implements PassStore {
  private store: LcmStore;
  private token: string;

  constructor(store: LcmStore, token: string) {
    this.store = store;
    this.token = token;
  }

  hasEntry(entryId: string): boolean {
    return this.store.hasEntry(entryId);
  }

  spanBounds(entryIds: readonly string[]): { firstEntryId: string; lastEntryId: string } | null {
    return this.store.spanBounds(entryIds);
  }

  rowsOf(entryIds: readonly string[]): Map<string, number> {
    return this.store.rowsOf(entryIds);
  }

  insertMessage(m: Parameters<IngestStore["insertMessage"]>[0]): number {
    return this.store.insertMessage(m);
  }

  insertFile(d: FileDescriptor, firstEntryId: string): void {
    this.store.insertFile(d, firstEntryId);
  }

  linkMessageFile(messageId: number, fileId: string): void {
    this.store.linkMessageFile(messageId, fileId);
  }

  uncoveredMessagesInSpan(firstEntryId: string, lastEntryId: string): StoredMessage[] {
    return this.store.uncoveredMessagesInSpan(firstEntryId, lastEntryId, this.token);
  }

  filesForMessages(ids: readonly number[]): Array<FileDescriptor & { messageId: number }> {
    return this.store.filesForMessages(ids);
  }

  frontier(firstEntryId: string, lastEntryId: string): SummaryNode[] {
    return this.store.frontier(firstEntryId, lastEntryId, this.token);
  }

  frontierAcross(firstEntryId: string, lastEntryId: string): SummaryNode[] {
    return this.store.frontierAcross(firstEntryId, lastEntryId, this.token);
  }

  getSummary(id: number): SummaryNode | undefined {
    return this.store.getSummary(id, this.token);
  }

  hasParentOver(firstEntryId: string, lastEntryId: string): boolean {
    return this.store.hasParentOver(firstEntryId, lastEntryId, this.token);
  }

  parentSummaryIds(summaryId: number): number[] {
    return this.store.parentSummaryIds(summaryId, this.token);
  }

  messagesByIds(ids: readonly number[]): StoredMessage[] {
    return this.store.messagesByIds(ids);
  }

  fileIdsForSummaries(ids: readonly number[]): string[] {
    return this.store.fileIdsForSummaries(ids);
  }

  insertSummary(s: InsertSummaryInput): InsertSummaryResult {
    return this.store.insertSummary({ ...s, run: this.token });
  }

  updateSummaryText(id: number, text: string, tokens: number, quality?: SummaryQuality): void {
    this.store.updateSummaryText(id, text, tokens, quality);
  }

  setThoroughText(id: number, thoroughText: string): void {
    this.store.setThoroughText(id, thoroughText);
  }
}

function rToFile(r: Record<string, unknown>): FileDescriptor {
  return {
    fileId: String(r.file_id),
    path: String(r.path),
    bytes: Number(r.bytes),
    sha256: String(r.sha256),
    kind: isFileKind(r.kind) ? r.kind : "text",
    preview: String(r.preview),
  };
}

function rToMessage(r: Record<string, unknown>): StoredMessage {
  return {
    id: Number(r.id),
    entryId: String(r.entry_id),
    role: normalizeRole(String(r.role)),
    text: textOf(r.text),
    tokens: Number(r.tokens),
    timestamp: Number(r.timestamp),
    ...(typeof r.payload === "string" ? { payload: r.payload } : {}),
    ...(r.removed_at == null ? {} : { removedAt: Number(r.removed_at) }),
  };
}

function rToSummary(r: Record<string, unknown>): SummaryNode {
  return {
    id: Number(r.id),
    kind: r.kind === "condensed" ? "condensed" : "leaf",
    text: textOf(r.text),
    tokens: Number(r.tokens),
    depth: Number(r.depth),
    firstEntryId: String(r.first_entry_id),
    lastEntryId: String(r.last_entry_id),
    createdAt: Number(r.created_at),
    quality: isSummaryQuality(r.quality) ? r.quality : "clean",
    ...(r.thorough_text != null
      ? { thoroughText: textOf(r.thorough_text), thoroughTokens: Number(r.thorough_tokens) }
      : {}),
  };
}

/** Selects a text column so that `textOf` gets all of it. */
type WholeText = (column: string) => string;

/** `node:sqlite` of Node 22 reads a text only up to its first NUL character. There
 * a text that has one comes as bytes. Looking for it costs a little, so a runtime
 * that reads all of it does not look. */
function wholeText(db: DatabaseSync): WholeText {
  const { text } = db.prepare("SELECT 'a' || char(0) || 'b' AS text").get() as { text: string };
  if (text.length === 3) return (column) => column;
  return (column) =>
    `iif(instr(${column}, char(0)) > 0, CAST(${column} AS BLOB), ${column}) AS ${column.split(".").at(-1)}`;
}

function textOf(value: unknown): string {
  return value instanceof Uint8Array ? Buffer.from(value).toString("utf8") : String(value);
}

function isLcmRole(value: unknown): value is LcmRole {
  return value === "user" || value === "assistant" || value === "toolResult" || value === "custom";
}

/** What a search is limited to. It belongs into the query: a filter that runs
 * after a LIMIT sees only the first rows. */
export interface RecallFilter {
  withinMessageIds?: ReadonlySet<number>;
  includeRemoved?: boolean;
  role?: LcmRole;
  dateStart?: number;
  dateEnd?: number;
}

function recallPredicates(filter: RecallFilter): { sql: string; args: Array<string | number> } {
  const parts: string[] = [];
  const args: Array<string | number> = [];
  if (filter.includeRemoved !== true) parts.push("m.removed_at IS NULL");
  if (filter.withinMessageIds !== undefined) {
    parts.push("m.id IN (SELECT value FROM json_each(?))");
    args.push(JSON.stringify([...filter.withinMessageIds]));
  }
  if (filter.role !== undefined) {
    parts.push("m.role = ?");
    args.push(filter.role);
  }
  if (filter.dateStart !== undefined) {
    parts.push("m.timestamp >= ?");
    args.push(filter.dateStart);
  }
  if (filter.dateEnd !== undefined) {
    parts.push("m.timestamp <= ?");
    args.push(filter.dateEnd);
  }
  return { sql: parts.map((part) => ` AND ${part}`).join(""), args };
}

const FIRST_MATCHES = 50;

interface MessageRow {
  id: number;
  entry_id: string;
  role: string;
  text: string;
  removed_at: number | null;
}

function rToScanned(r: MessageRow): ScannedRow {
  return {
    rowid: Number(r.id),
    entryId: r.entry_id,
    role: r.role,
    text: textOf(r.text),
    removed: r.removed_at != null,
  };
}

const WORDS_OF = (table: string, name: string): string =>
  `CREATE VIRTUAL TABLE IF NOT EXISTS temp.${name} USING fts5vocab(main, ${table}, instance)`;

/** The length of a text in words, as FTS5 stores it: a varint for each column. */
function wordCount(sizes: Uint8Array): number {
  let count = 0;
  for (const byte of sizes) {
    count = count * 128 + (byte & 127);
    if (byte < 128) break;
  }
  return count;
}

let oneText: DatabaseSync | undefined;
let indexedText: string | undefined;

/** An index of its own that holds only this text, by the rules of the real one. */
function indexAlone(text: string): DatabaseSync {
  if (oneText === undefined) {
    oneText = new DatabaseSync(":memory:");
    oneText.exec("CREATE VIRTUAL TABLE one USING fts5(text, entry_id UNINDEXED)");
    oneText.exec(WORDS_OF("one", "one_words"));
  }
  if (text !== indexedText) {
    indexedText = undefined;
    oneText.exec("DELETE FROM one");
    oneText.prepare("INSERT INTO one (rowid, text) VALUES (1, ?)").run(text);
    indexedText = text;
  }
  return oneText;
}

/** Whether the index would find a pattern in this text. */
export function indexWouldFind(pattern: string, text: string): boolean {
  const alone = indexAlone(text.slice(0, FTS_PREFIX_CHARS));
  return alone.prepare("SELECT 1 FROM one WHERE one MATCH ?").get(pattern) !== undefined;
}

/** A word as the index has it, or the beginning of words. */
export interface IndexWord {
  word: string;
  isBeginning: boolean;
}

/** The words of a quoted phrase as the index has them. */
export function indexWordsOf(phrase: string): IndexWord[] {
  const isBeginning = phrase.endsWith("*");
  const text = phrase.slice(1, isBeginning ? -2 : -1).replaceAll('""', '"');
  const rows = indexAlone(text)
    .prepare("SELECT term FROM temp.one_words ORDER BY offset")
    .all() as Array<{ term: string }>;
  return rows.map(({ term }, i) => ({
    word: term,
    isBeginning: isBeginning && i === rows.length - 1,
  }));
}

const beginningOf = ({ word }: IndexWord): string => `"${word.replaceAll('"', '""')}"*`;

/** How often the index would have each word in this text, and the length in words. */
export function wordStatsOf(
  text: string,
  words: readonly IndexWord[],
): { counts: number[]; length: number } {
  const alone = indexAlone(text);
  const count = alone.prepare("SELECT count(*) n FROM temp.one_words WHERE term = ?");
  const begins = alone.prepare("SELECT count(*) n FROM one WHERE one MATCH ?");
  const size = alone.prepare("SELECT sz FROM one_docsize WHERE id = 1").get() as { sz: Uint8Array };
  const counts = words.map((word) => {
    const row = word.isBeginning ? begins.get(beginningOf(word)) : count.get(word.word);
    return Number((row as { n: number }).n);
  });
  return { counts, length: wordCount(size.sz) };
}

const MATCHING_ROWS =
  "FROM messages_fts f JOIN messages m ON m.id = f.rowid WHERE messages_fts MATCH ?";

/** Takes the limit and the offset after its own arguments. */
function grepSql(
  pattern: string,
  filter: RecallFilter,
  whole: WholeText,
): { sql: string; args: Array<string | number> } {
  const extra = recallPredicates(filter);
  return {
    // The row breaks a tie, so that pages neither repeat a hit nor skip one.
    sql: `SELECT m.id, m.entry_id, m.role, ${whole("m.text")}, m.removed_at ${MATCHING_ROWS}${extra.sql} ORDER BY rank, m.id LIMIT ? OFFSET ?`,
    args: [pattern, ...extra.args],
  };
}

function grepCountSql(
  pattern: string,
  filter: RecallFilter,
): { sql: string; args: Array<string | number> } {
  const extra = recallPredicates(filter);
  return { sql: `SELECT COUNT(*) c ${MATCHING_ROWS}${extra.sql}`, args: [pattern, ...extra.args] };
}

function messagePageSql(
  fromRowId: number,
  limit: number,
  filter: RecallFilter,
  direction: "forward" | "back",
  whole: WholeText,
): { sql: string; args: Array<string | number> } {
  const extra = recallPredicates(filter);
  const [side, order] = direction === "back" ? ["<", "DESC"] : [">", "ASC"];
  return {
    sql: `SELECT m.id, m.entry_id, m.role, ${whole("m.text")}, m.removed_at FROM messages m WHERE m.rowid ${side} ?${extra.sql} ORDER BY m.rowid ${order} LIMIT ?`,
    args: [fromRowId, ...extra.args, limit],
  };
}

/** The summaries that tell about a message that was taken back, themselves or
 * through a child. They count for nothing until the message is in the history again.
 * `CROSS JOIN` keeps the order: SQLite would begin with every link there is. */
const STALE_SUMMARIES = `
  WITH RECURSIVE stale(id) AS (
    SELECT p.summary_id FROM messages m
      CROSS JOIN provenance p ON p.child_type = 'message' AND p.child_id = m.id
     WHERE m.removed_at IS NOT NULL
    UNION
    SELECT p.summary_id FROM stale
      CROSS JOIN provenance p ON p.child_type = 'summary' AND p.child_id = stale.id
  )
  SELECT id FROM stale`;

/** Few rows are removed, and without it every question about them reads all rows. */
const CREATE_REMOVED_INDEX =
  "CREATE INDEX IF NOT EXISTS idx_messages_removed ON messages(id) WHERE removed_at IS NOT NULL";

const CREATE_SPAN_INDEX =
  "CREATE UNIQUE INDEX IF NOT EXISTS idx_summaries_span ON summaries(first_entry_id, last_entry_id, kind)";
