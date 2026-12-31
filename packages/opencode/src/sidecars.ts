import { createHash } from "node:crypto";
import { existsSync, readdirSync } from "node:fs";
import { basename, join } from "node:path";

import {
  closeUnused,
  LcmStore,
  sanitizeSidecarId,
  SidecarStores,
  type SidecarRef,
} from "lossless-core";

export type { SidecarRef };

/** Between the plain name and the hash. No plain name has one. */
const HASH_MARK = "~";

/** Most file systems allow 255, and SQLite, a backup and an export add their own. */
const LONGEST_PLAIN = 180;

/** One SQLite sidecar per OpenCode session, opened on first use and held for
 * the plugin lifetime. Reads through `peek` never create a store, so recall
 * tools against a session with no history answer explained instead of
 * conjuring an empty database file.
 *
 * A file is named after the id of its session. An API client can choose an id that no
 * file can be named after, or that differs from another one only in capitals, which
 * macOS and Windows take for the same name. Such a session gets a name with a hash.
 * The ids that OpenCode makes itself are plain names. */
export class Sidecars extends SidecarStores {
  readonly #paths = new Map<string, string>();

  constructor(dir: string) {
    super({ dir });
  }

  override pathFor(sessionId: string): string {
    let path = this.#paths.get(sessionId);
    if (path === undefined) {
      path = this.#find(sessionId);
      this.#paths.set(sessionId, path);
    }
    return path;
  }

  /** The names are the ids of the sessions, as far as the files tell them. */
  override list(excludeSessionId?: string): SidecarRef[] {
    return super.list(excludeSessionId).map((ref) => {
      if (!ref.id.includes(HASH_MARK)) return ref;
      const [id] = sessionIdsIn(ref.path) ?? [];
      return id === undefined ? ref : { id, path: ref.path };
    });
  }

  /** Older versions gave two such sessions one file. Whoever has messages in it keeps
   * it, so nobody loses what is stored. A session that has none gets its own. */
  #find(sessionId: string): string {
    const plain = sanitizeSidecarId(sessionId);
    const fileOf = (stem: string): string => join(this.dir, `${stem}${this.extension}`);
    const [shared, own] = [
      fileOf(plain),
      fileOf(`${plain.slice(0, LONGEST_PLAIN)}${HASH_MARK}${hashOf(sessionId)}`),
    ];
    if (existsSync(own)) return own;
    const isPlain = plain === sessionId;
    if (!existsSync(shared)) return isPlain ? shared : own;
    const ids = sessionIdsIn(shared);
    // It cannot be read now, or has messages from an import alone.
    if (ids === undefined || ids.includes(sessionId)) return shared;
    // Without a message it belongs to the one it is named after, to the letter.
    const isNamedAfter = isPlain && readdirSync(this.dir).includes(basename(shared));
    return isNamedAfter && ids.length === 0 ? shared : own;
  }
}

function hashOf(sessionId: string): string {
  return createHash("sha256").update(sessionId).digest("hex").slice(0, 16);
}

/** As macOS and Windows see it. A name with a hash holds only the beginning, and an import
 * can come from a session with the same one. */
function isSameFile(id: string, stem: string): boolean {
  const [plain = "", hash] = stem.toLowerCase().split(HASH_MARK);
  const wanted = sanitizeSidecarId(id).toLowerCase();
  return hash === undefined ? wanted === plain : hashOf(id) === hash;
}

/** The sessions whose messages a sidecar was written for: every version has put the id
 * in front of each message. What was imported can come from any session, so only ids
 * that lead to this file count. Undefined when the file does not tell. */
export function sessionIdsIn(path: string): string[] | undefined {
  const stem = basename(path, ".sqlite");
  let store: LcmStore | undefined;
  try {
    store = new LcmStore(path, { queryOnly: true });
    const marks = store.entryMarks();
    const ids = marks
      .map(
        ({ entryId }) => /^(.+):(?:prompt|text|tool|summary|compaction|note):/.exec(entryId)?.[1],
      )
      .filter((id) => id !== undefined && isSameFile(id, stem));
    return ids.length === 0 && marks.length > 0 ? undefined : [...new Set(ids as string[])];
  } catch {
    return undefined;
  } finally {
    if (store !== undefined) closeUnused(path, store);
  }
}
