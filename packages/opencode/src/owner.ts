/** Which OpenCode database a sidecar belongs to. Several databases can share one
 * sidecar folder: another release channel, or `OPENCODE_DB`. One of them says "no
 * such session" about every session of the others, so its word counts only for a
 * sidecar that carries its mark and no other one. */

import { createHash, randomUUID } from "node:crypto";
import { realpathSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { join, resolve } from "node:path";

import { closeUnused, errorText, LcmStore } from "lossless-core";

import type { StorageDomain } from "./host.ts";
import type { Sidecars } from "./sidecars.ts";

export interface Ownership {
  /** Mark the open sidecar of a session that this host has just worked on. */
  claim(sessionID: string): Promise<void>;
  /** Whether a sidecar carries the mark of this host's database alone. */
  owns(sessionID: string): Promise<boolean>;
}

const SHARED_CHANNELS = ["latest", "dev", "beta", "next", "prod"];

/** The path and the identity of the file OpenCode keeps its sessions in, by the
 * rules of 2.6.7. Undefined when there is none, and then nothing gets a mark. */
export function databaseFile(channel: string | undefined): string | undefined {
  const { OPENCODE_DB, OPENCODE_DISABLE_CHANNEL_DB, XDG_DATA_HOME } = process.env;
  const isShared =
    channel === undefined ||
    SHARED_CHANNELS.includes(channel) ||
    OPENCODE_DISABLE_CHANNEL_DB === "1" ||
    OPENCODE_DISABLE_CHANNEL_DB === "true";
  const name = isShared ? "opencode.db" : `opencode-${channel.replace(/[^\w.-]/g, "-")}.db`;
  const folder = join(XDG_DATA_HOME || join(homedir(), ".local", "share"), "opencode");
  try {
    const path = realpathSync(resolve(folder, OPENCODE_DB ?? name));
    const { ino, birthtimeNs } = statSync(path, { bigint: true });
    return `${path}\n${ino}\n${birthtimeNs}`;
  } catch {
    return undefined;
  }
}

/** A mark is made of the file and of a random value that the database itself keeps
 * for each session. A copy is another file. An older copy put back in its place has
 * no value for the sessions that came later. */
export function createOwnership(deps: {
  sidecars: Sidecars;
  storage: StorageDomain | undefined;
  channel: string | undefined;
  /** Told once why sidecars get no mark. */
  warn?: (text: string) => void;
}): Ownership {
  const { sidecars, storage } = deps;
  let hasWarned = false;
  const claimed = new Set<string>();
  const keyOf = (sessionID: string): string => `sidecar:${sessionID}`;
  const markOf = async (sessionID: string): Promise<string | undefined> => {
    const value = await storage?.get(keyOf(sessionID));
    const file = databaseFile(deps.channel);
    if (typeof value !== "string" || file === undefined) return undefined;
    return createHash("sha256").update(`${file}\n${value}`).digest("hex");
  };
  return {
    async claim(sessionID) {
      if (storage === undefined || claimed.has(sessionID)) return;
      claimed.add(sessionID);
      try {
        const key = keyOf(sessionID);
        if ((await storage.get(key)) === undefined) await storage.set(key, randomUUID());
        const mark = await markOf(sessionID);
        if (mark !== undefined) sidecars.peek(sessionID)?.addOwner(mark);
      } catch (error) {
        // Without a mark the sidecar stays. The next event tries again.
        claimed.delete(sessionID);
        if (!hasWarned) {
          hasWarned = true;
          deps.warn?.(
            `LCM: sidecars cannot be marked, so /lossless-gc will keep them: ${errorText(error)}`,
          );
        }
      }
    },
    async owns(sessionID) {
      const mark = await markOf(sessionID);
      if (mark === undefined) return false;
      const path = sidecars.pathFor(sessionID);
      const store = new LcmStore(path, { queryOnly: true });
      try {
        const owners = store.owners();
        return owners.length === 1 && owners[0] === mark;
      } finally {
        closeUnused(path, store);
      }
    },
  };
}
