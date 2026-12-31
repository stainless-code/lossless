/** The file stem for a session id, and back. The harness takes any text as an id and
 * writes its own folders almost this way (`encodeSegment` in
 * `dsh-session-persistence-jsonl`): two ids never share a name, and none leaves the
 * folder. Capitals are written as codes too, because macOS and Windows take `A` and `a`
 * for the same file. The ids that the harness makes itself have none. */

import { createHash } from "node:crypto";

/** File systems allow 255, and SQLite and a backup add their own endings. */
const LONGEST_STEM = 200;

/** Starts a name that is a hash. No id leads to it otherwise: `~` is a code itself. */
const HASHED = "~~";

export function stemOf(sessionId: string): string {
  const coded = sessionId.replace(
    /[^a-z0-9._-]/g,
    (unit) => `~${unit.charCodeAt(0).toString(16).toUpperCase().padStart(4, "0")}`,
  );
  if (coded.length > LONGEST_STEM) {
    return `${HASHED}${createHash("sha256").update(sessionId, "utf16le").digest("hex")}`;
  }
  // Also `.x`: the harness does without it, but such a file would be hidden.
  return coded.startsWith(".") ? `~002E${coded.slice(1)}` : coded;
}

/** The id behind a stem, or undefined for one that is too long to be in the name, and
 * for a file that somebody else has named. */
export function sessionIdOf(stem: string): string | undefined {
  const id = stem.replace(/~([0-9A-F]{4})/g, (_, code: string) =>
    String.fromCharCode(Number.parseInt(code, 16)),
  );
  return stemOf(id) === stem ? id : undefined;
}
