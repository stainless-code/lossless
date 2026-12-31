/** Copies every session into its sidecar. The harness keeps the whole log of a
 * session, so the mirror does not collect what it is told: it reads the log from the
 * start, in order, and an event only says that there is more to read. A plugin that
 * was installed late, a crash and a restart are therefore the same case. */

import type { Session } from "@deepseek-ai/dsh-session";
import { errorText, ingestEntries, SidecarStores } from "lossless-core";
import type { IngestibleEntry, LcmStore } from "lossless-core";

import { entryOf, type ToolNames } from "./entries.ts";

/** Events read at once. Between two pages the harness gets its turn. */
const PAGE_EVENTS = 500;

interface Followed {
  readonly session: Session;
  /** The first event that has not been read. */
  next: Session["seq"];
  readonly toolNames: ToolNames;
  /** The reading under way. A second one never runs beside it. */
  reading: Promise<void> | undefined;
}

export interface MirrorDeps {
  readonly dir: string;
  /** Told once per session why nothing is being stored. */
  readonly warn: (text: string) => void;
}

export class Mirror {
  readonly #deps: MirrorDeps;
  readonly #followed = new Map<string, Followed>();
  readonly #warned = new Set<string>();
  #stores: SidecarStores | undefined;
  #isClosed = false;

  constructor(deps: MirrorDeps) {
    this.#deps = deps;
  }

  /** Read what a session has that its sidecar has not. Never throws: the harness
   * would refuse to open a session whose observer throws. */
  read(session: Session): void {
    if (this.#isClosed) return;
    const known = this.#followed.get(session.id);
    const followed =
      known?.session === session
        ? known
        : {
            session,
            next: 0 as Session["seq"],
            toolNames: new Map(),
            reading: undefined,
          };
    this.#followed.set(session.id, followed);
    followed.reading ??= this.#readOn(followed);
  }

  /** The sidecar of a session with everything in it that the log holds by now, or
   * undefined when it could not be brought up to date. */
  async upToDate(session: Session): Promise<LcmStore | undefined> {
    const end = session.seq;
    this.read(session);
    const followed = this.#followed.get(session.id);
    await followed?.reading;
    if (followed === undefined || followed.next < end || this.#isClosed) return undefined;
    return this.#stores?.for(session.id);
  }

  /** The harness has let go of a session: read the rest and close its sidecar. */
  async release(session: Session): Promise<void> {
    this.read(session);
    const followed = this.#followed.get(session.id);
    await followed?.reading;
    // It may have been opened again in the meantime.
    if (this.#isClosed || this.#followed.get(session.id) !== followed) return;
    this.#followed.delete(session.id);
    this.#stores?.release(session.id);
  }

  /** Read the rest of every session and close all sidecars. */
  async close(): Promise<void> {
    this.#isClosed = true;
    for (const followed of this.#followed.values()) await followed.reading;
    this.#stores?.close();
  }

  /** One transaction per page: each one costs a write to the disk that is waited for. */
  #store(sessionId: string, entries: readonly IngestibleEntry[]): void {
    this.#stores ??= new SidecarStores({ dir: this.#deps.dir });
    const store = this.#stores.for(sessionId);
    const missing = entries.filter((entry) => !store.hasEntry(entry.entryId));
    if (missing.length > 0) store.transaction(() => ingestEntries(store, missing));
  }

  async #readOn(followed: Followed): Promise<void> {
    const { session, toolNames } = followed;
    try {
      // The session is not there yet while the harness announces it.
      await nextTurn();
      while (followed.next < session.seq) {
        const events = await session.readEvents(
          followed.next,
          Math.min(followed.next + PAGE_EVENTS, session.seq) as Session["seq"],
        );
        const entries = events
          .map((event) => entryOf(event, toolNames))
          .filter((entry) => entry !== undefined);
        if (entries.length > 0) this.#store(session.id, entries);
        followed.next = (followed.next + events.length) as Session["seq"];
        await nextTurn();
      }
    } catch (error) {
      // The place in the log is kept, so the next event tries again.
      if (!this.#warned.has(session.id)) {
        this.#warned.add(session.id);
        this.#deps.warn(`Lossless could not store session ${session.id}: ${errorText(error)}`);
      }
    } finally {
      // In the same step as the last look at the log, or an event in between is missed.
      followed.reading = undefined;
    }
  }
}

function nextTurn(): Promise<void> {
  return new Promise((resolve) => setImmediate(resolve));
}
