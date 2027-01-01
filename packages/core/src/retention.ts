import { createHash } from "node:crypto";
import { readdirSync, statSync, utimesSync } from "node:fs";
import { basename, dirname, join } from "node:path";

import { exportTranscript, writeWholeFile } from "./export.ts";
import { folderIdentity, LcmStore, type SessionFileRecord } from "./store.ts";
import { dropSidecarFiles } from "./util/sidecar-store.ts";

export const SCRATCH_MAX_AGE_MS = 30 * 24 * 60 * 60 * 1000;
/** A store used this recently is left alone. Pi writes a session's file only with
 * its first answer, so the store of an open session can be there before it. */
export const RECENT_USE_MS = 24 * 60 * 60 * 1000;

export const USED_RECENTLY = "used in the last 24 hours";

export interface DbFootprint {
  path: string;
  name: string;
  /** On the disk, with the log beside it. */
  sizeBytes: number;
  modifiedAt: number;
}

export interface GcCandidate extends DbFootprint {
  reason: "session-gone" | "scratch-expired";
  /** Why it can go, for the user. */
  why: string;
}

/** `in-use` needs no word. A `kept` store is one nobody can be sure about. */
export type StoreFate =
  | { kind: "removable"; reason: GcCandidate["reason"]; why: string }
  | { kind: "in-use" }
  | { kind: "kept"; why: string };

export interface RetentionPlan {
  removable: GcCandidate[];
  /** Stores nobody can be sure about, and why. */
  kept: Array<DbFootprint & { why: string }>;
}

/** A place that could not be read, which says nothing about what is in it. */
export class UnreadablePlace extends Error {
  constructor(path: string, error: unknown) {
    super(`cannot read ${path} (${codeOf(error) ?? String(error)})`);
    this.name = "UnreadablePlace";
  }
}

export function hashSessionPath(sessionFilePath: string): string {
  return createHash("sha256").update(sessionFilePath).digest("hex").slice(0, 16);
}

export function listDbFootprints(dir: string): DbFootprint[] {
  const out: DbFootprint[] = [];
  let entries: string[];
  try {
    entries = readdirSync(dir);
  } catch {
    return out;
  }
  for (const name of entries) {
    if (!name.endsWith(".db")) continue;
    const path = join(dir, name);
    const footprint = dbFootprint(path);
    if (footprint) out.push(footprint);
  }
  return out.sort((a, b) => a.name.localeCompare(b.name));
}

export function dbFootprint(path: string): DbFootprint | undefined {
  try {
    const { size, mtimeMs } = statSync(path);
    if (!statSync(path).isFile()) return undefined;
    // What a session writes stays in the log beside the store for a while. An empty
    // log says nothing: a build of SQLite that keeps it leaves one after a mere look,
    // and so does a disk without room for more.
    const log = statSync(`${path}-wal`, { throwIfNoEntry: false });
    return {
      path,
      name: basename(path),
      // Before the log is taken over, the store itself can be one empty page.
      sizeBytes: size + (log?.size ?? 0),
      modifiedAt: Math.max(mtimeMs, log !== undefined && log.size > 0 ? log.mtimeMs : 0),
    };
  } catch {
    return undefined;
  }
}

/** Which stores can go. Only a store whose session is known to be gone can, and
 * a place that cannot be read ends the search with `UnreadablePlace`. */
export function retentionPlan(opts: {
  dirs: readonly string[];
  liveDbPath: string | undefined;
  now: number;
}): RetentionPlan {
  const plan: RetentionPlan = { removable: [], kept: [] };
  for (const footprint of opts.dirs.flatMap(listDbFootprints)) {
    if (footprint.path === opts.liveDbPath) continue;
    const fate = storeFate(footprint, opts.now);
    if (fate.kind === "removable") plan.removable.push({ ...footprint, ...fate });
    if (fate.kind === "kept") plan.kept.push({ ...footprint, why: fate.why });
  }
  return plan;
}

export function storeFate(store: DbFootprint, now: number): StoreFate {
  const age = now - store.modifiedAt;
  if (store.name.startsWith("scratch-")) {
    if (age <= SCRATCH_MAX_AGE_MS) return { kind: "in-use" };
    const why = `a session without a file, not used for ${Math.floor(age / 86_400_000)} days`;
    return { kind: "removable", reason: "scratch-expired", why };
  }
  const session = recordedSession(store.path);
  if (session === undefined) {
    return { kind: "kept", why: "does not name its session, because an older version wrote it" };
  }
  if (hashSessionPath(session.path) !== basename(store.name, ".db")) {
    return { kind: "kept", why: "names the session of another store" };
  }
  return sessionFate(session, age);
}

/** Whether a session was deleted, or is only away for now. `age` is the time since the
 * last use of its store. */
export function sessionFate(session: SessionFileRecord, age: number): StoreFate {
  if (entryExists(session.path)) return { kind: "in-use" };
  const folder = dirname(session.path);
  if (!entryExists(folder)) return { kind: "kept", why: `the folder ${folder} is missing` };
  try {
    if (readdirSync(folder).includes(basename(session.path))) return { kind: "in-use" };
  } catch (error) {
    throw new UnreadablePlace(folder, error);
  }
  const identity = folderIdentity(folder);
  if (session.folder === undefined || identity === undefined) {
    return { kind: "kept", why: `another disk could be at ${folder}, nothing tells them apart` };
  }
  if (session.folder !== identity) {
    return {
      kind: "kept",
      why: `${folder} is not known to be the folder it was: a disk may be missing, or the system does not say when a folder was made`,
    };
  }
  if (age < RECENT_USE_MS) return { kind: "kept", why: USED_RECENTLY };
  return {
    kind: "removable",
    reason: "session-gone",
    why: `its session file is gone: ${session.path}`,
  };
}

/** Write everything that is stored to a file, and only then delete the store. */
export function exportThenDrop(path: string, exportTo: string): void {
  const store = new LcmStore(path, { queryOnly: true });
  let rows = "";
  try {
    rows = exportTranscript(store).toJSONL();
  } finally {
    store.close();
  }
  writeWholeFile(exportTo, `${rows}\n`);
  dropSidecarFiles(path);
}

/** What the last list of a gc has shown. Only that can be deleted: a session can go between
 * the list and `--apply`, and nobody has seen its store then. */
export class ListedStores {
  #paths: ReadonlySet<string> = new Set();

  show(stores: ReadonlyArray<{ readonly path: string }>): void {
    this.#paths = new Set(stores.map(({ path }) => path));
  }

  /** The found ones that were listed, and how many were not. A list is good for once.
   * Undefined when there is none. */
  take<Store extends { readonly path: string }>(
    found: readonly Store[],
  ): { listed: Store[]; others: number } | undefined {
    const paths = this.#paths;
    this.#paths = new Set();
    if (paths.size === 0) return undefined;
    const listed = found.filter(({ path }) => paths.has(path));
    return { listed, others: found.length - listed.length };
  }
}

/** Close a store that was only looked into, without making it look used. After a
 * crash its log is still beside it, and whoever closes the store next folds the log
 * in, which sets the time of the file. The time is read last, so that what another
 * process wrote meanwhile counts. One that has it open keeps the log. */
export function closeUnused(path: string, store: LcmStore): void {
  const lastUse = dbFootprint(path)?.modifiedAt;
  store.close();
  const now = dbFootprint(path)?.modifiedAt;
  if (lastUse !== undefined && now !== undefined && now > lastUse) {
    utimesSync(path, new Date(), lastUse / 1_000);
  }
}

function recordedSession(path: string): SessionFileRecord | undefined {
  let store: LcmStore | undefined;
  try {
    store = new LcmStore(path, { queryOnly: true });
    return store.sessionFile();
  } catch {
    return undefined;
  } finally {
    if (store !== undefined) closeUnused(path, store);
  }
}

/** False only when the place itself says that there is no such entry. */
function entryExists(path: string): boolean {
  try {
    statSync(path);
    return true;
  } catch (error) {
    if (codeOf(error) === "ENOENT" || codeOf(error) === "ENOTDIR") return false;
    throw new UnreadablePlace(path, error);
  }
}

function codeOf(error: unknown): string | undefined {
  return (error as NodeJS.ErrnoException | undefined)?.code;
}
