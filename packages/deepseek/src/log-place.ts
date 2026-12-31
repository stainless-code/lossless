/** Where the harness keeps the log of a session. A sidecar can be the only copy that is
 * left of a conversation, so it goes only when it is certain that somebody has deleted the
 * session, and not that a folder is away for now. */

import { hostname } from "node:os";
import { dirname } from "node:path";

import {
  folderIdentity,
  type LcmStore,
  sessionFate,
  type SessionFileRecord,
  type StoreFate,
} from "lossless-core";

/** One place where a session was opened with this plugin. Two homes of `dsh`, or two
 * machines, can share the folder of the sidecars and each have a log of their own. Its
 * path is the folder of the session, inside the one of the project. */
interface LogPlace extends SessionFileRecord {
  readonly machine: string;
  /** The harness's own store of sessions. */
  readonly store: string | undefined;
}

const PLACES = "log-places";
const SESSION = "session";

/** Note in the sidecar whose it is, and that the log of the session lies here now. */
export function noteLogPlace(
  sidecar: LcmStore,
  sessionId: string,
  store: string | undefined,
  logPath: string,
): void {
  const path = dirname(logPath);
  const machine = hostname();
  const place: LogPlace = { machine, store, path, folder: folderIdentity(dirname(path)) };
  const others = placesOf(sidecar).filter((one) => one.machine !== machine || one.path !== path);
  write(sidecar, SESSION, sessionId);
  write(sidecar, PLACES, JSON.stringify([...others, place]));
}

/** The session that a sidecar was made for. A copy of the file says the same one. */
export function sessionNotedIn(sidecar: LcmStore): string | undefined {
  return sidecar.note(SESSION);
}

/** What became of the session, `age` after its sidecar was last used. It is gone when it
 * was deleted at every place. Throws `UnreadablePlace` when one cannot be looked at. */
export function fateOfSession(sidecar: LcmStore, age: number): StoreFate {
  const fates = placesOf(sidecar).map((place) => fateAt(place, age));
  return (
    fates.find(({ kind }) => kind !== "removable") ??
    fates[0] ?? { kind: "kept", why: "it does not say where the harness kept the session" }
  );
}

/** The harness has deleted its session here. Whether another place can still have it. */
export function isLeftElsewhere(sidecar: LcmStore, store: string | undefined): boolean {
  const others = placesOf(sidecar).filter(
    (one) => one.machine !== hostname() || one.store !== store,
  );
  if (others.every(isGone)) return false;
  write(sidecar, PLACES, JSON.stringify(others));
  return true;
}

function isGone(place: LogPlace): boolean {
  try {
    return fateAt(place, Number.POSITIVE_INFINITY).kind === "removable";
  } catch {
    return false;
  }
}

function fateAt(place: LogPlace, age: number): StoreFate {
  return place.machine === hostname()
    ? sessionFate(place, age)
    : { kind: "kept", why: `the machine ${place.machine} had the session too` };
}

function placesOf(sidecar: LcmStore): LogPlace[] {
  return JSON.parse(sidecar.note(PLACES) ?? "[]") as LogPlace[];
}

function write(sidecar: LcmStore, note: string, value: string): void {
  if (sidecar.note(note) !== value) sidecar.setNote(note, value);
}
