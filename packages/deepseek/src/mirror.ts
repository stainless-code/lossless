/** Copies every session into its sidecar. The harness keeps the whole log of a
 * session, so the mirror does not collect what it is told: it reads the log from the
 * start, in order, and an event only says that there is more to read. A plugin that
 * was installed late, a crash and a restart are therefore the same case. */

import { existsSync } from "node:fs";

import type { Session, SessionEvent } from "@deepseek-ai/dsh-session";
import {
  dropSidecarFiles,
  errorText,
  importTranscript,
  ingestEntries,
  SidecarStores,
} from "lossless-core";
import type { ExportRow, ImportResult, IngestibleEntry, LcmStore } from "lossless-core";

import { checkpointTextOf, type EntryReader, entryReader } from "./entries.ts";
import { adoptFrom, hasToInherit, inherit } from "./inherit.ts";
import { isLeftElsewhere, noteLogPlace } from "./log-place.ts";
import { stemOf } from "./sidecar-name.ts";

/** Events read at once. Between two pages the harness gets its turn. */
const PAGE_EVENTS = 500;

/** A write waits this long for another process that holds the file, and the harness
 * stands still meanwhile. The messages are in its log, so nothing is lost by waiting
 * for a better time instead. */
const BUSY_MS = 250;

/** The pause after a failure, twice as long after each further one. */
const FIRST_PAUSE_MS = 5_000;
const LONGEST_PAUSE_MS = 10 * 60_000;

/** How often, and how far apart, to look for the log of a session that ends. */
const LAST_LOOKS = 50;
const LOOK_EVERY_MS = 10;

/** The ids of messages that came from an export, and that the log does not have. */
const IMPORTED = "imported";

interface Followed {
  readonly session: Session;
  /** The first event that has not been read. */
  next: Session["seq"];
  readonly entries: EntryReader;
  /** Whether the whole log was read once, and the sidecar compared with it. */
  isCompared: boolean;
  /** Whether the sidecar says where the log lies. */
  isPlaced: boolean;
  /** What the harness has copied from another session: messages, and checkpoints. */
  readonly inherited: { readonly entryIds: string[]; readonly checkpoints: string[] };
  /** The reading under way. A second one never runs beside it. */
  reading: Promise<void> | undefined;
  failures: number;
  /** No reading before this time. */
  pausedUntil: number;
}

export interface SessionFiles {
  readonly id: string | undefined;
  has(sessionId: string): Promise<boolean>;
  /** The file of its log, once there is one. */
  logOf(sessionId: string): Promise<string | undefined>;
}

export interface MirrorDeps {
  readonly dir: string;
  /** Have the harness write a session to the disk. */
  readonly flush: (session: Session) => Promise<unknown>;
  /** Whether the harness still works with a session. */
  readonly isOpen: (session: Session) => boolean;
  /** The harness's own store of sessions. */
  readonly sessions: () => SessionFiles | undefined;
  /** Told once for each problem of a session. */
  readonly warn: (text: string, sessionId?: string) => void;
}

export class Mirror {
  readonly #deps: MirrorDeps;
  readonly #followed = new Map<string, Followed>();
  readonly #warned = new Set<string>();
  #stores: SidecarStores | undefined;
  #isClosed = false;
  #hasNoPlaces = false;

  constructor(deps: MirrorDeps) {
    this.#deps = deps;
  }

  /** Read what a session has that its sidecar has not. Never throws: the harness
   * would refuse to open a session whose observer throws. */
  read(session: Session): void {
    if (this.#isClosed) return;
    const known = this.#followed.get(session.id);
    const followed = known?.session === session ? known : follow(session);
    this.#followed.set(session.id, followed);
    if (Date.now() < followed.pausedUntil) return;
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

  /** The sidecar to read from: up to date, or as far as it came. Undefined as long as
   * nothing is stored. */
  async readable(session: Session): Promise<LcmStore | undefined> {
    return (await this.upToDate(session)) ?? this.#stores?.peek(session.id);
  }

  /** Take over an exported conversation. What the log of this session does not have can
   * be found from then on, and does not count as taken back. */
  async import(session: Session, rows: readonly ExportRow[]): Promise<ImportResult | undefined> {
    const end = session.seq;
    await this.upToDate(session);
    const followed = this.#followed.get(session.id);
    if (followed === undefined || followed.next < end || this.#isClosed) return undefined;
    const store = this.#sidecar(session.id);
    const { entries } = followed;
    const result = importTranscript(store, rows, (id) => (entries.has(id) ? "live" : "unknown"));
    if (result.refused === undefined) {
      const foreign = rows.flatMap((row) =>
        row.rowType === "message" && !entries.has(row.entryId) ? [row.entryId] : [],
      );
      store.setNote(IMPORTED, JSON.stringify([...new Set([...importedInto(store), ...foreign])]));
    }
    return result;
  }

  /** Whether this session began as a copy of the other one, and has every message of the
   * copy from it. Both are open here. */
  isCopyOf(session: Session, other: Session): boolean {
    const { entryIds } = this.#followed.get(session.id)?.inherited ?? { entryIds: [] };
    const entries = this.#followed.get(other.id)?.entries;
    return entryIds.length > 0 && entryIds.every((id) => entries?.has(id) === true);
  }

  /** Take over what the origin of a copy has summarized by now. Without an effect when the
   * copy has summaries of its own already. */
  async inheritMore(session: Session, origin: Session): Promise<void> {
    const store = this.#stores?.peek(session.id);
    const followed = this.#followed.get(session.id);
    if (store === undefined || followed === undefined) return;
    try {
      await adoptFrom(this.#open().pathFor(origin.id), store, followed.inherited);
    } catch {
      // It has gone its own way. Then it summarizes the rest by itself.
    }
  }

  /** Whether a session is open here. */
  has(sessionId: string): boolean {
    return this.#followed.has(sessionId) || this.#stores?.peek(sessionId) !== undefined;
  }

  /** The harness has let go of a session: read the rest and close its sidecar. Never
   * rejects, and neither does `forget`: nobody waits for them, and a rejection that
   * nobody takes ends the harness. */
  async release(session: Session): Promise<void> {
    this.read(session);
    const followed = this.#followed.get(session.id);
    if (followed?.session === session) await this.#readRest(followed);
    // It may have been opened again in the meantime.
    if (this.#isClosed || this.#followed.get(session.id) !== followed) return;
    this.#followed.delete(session.id);
    try {
      this.#stores?.release(session.id);
    } catch (error) {
      this.#warnOnce(session.id, `Its sidecar could not be closed: ${errorText(error)}`);
    }
  }

  /** Somebody has deleted a session for good, and with it what is stored of it. */
  async forget(sessionId: string): Promise<void> {
    const followed = this.#followed.get(sessionId);
    this.#followed.delete(sessionId);
    await followed?.reading;
    // One with the same id can have been started since.
    if (this.#followed.has(sessionId)) return;
    try {
      const stores = this.#open();
      const path = stores.pathFor(sessionId);
      const isKept =
        existsSync(path) && isLeftElsewhere(stores.for(sessionId), this.#deps.sessions()?.id);
      stores.release(sessionId);
      if (!isKept) dropSidecarFiles(path);
    } catch (error) {
      this.#deps.warn(
        `The harness deleted session ${sessionId}, but its stored messages could not be deleted: ${errorText(error)}`,
      );
    }
  }

  /** Read the rest of every session and close all sidecars. */
  async close(): Promise<void> {
    this.#isClosed = true;
    for (const followed of this.#followed.values()) await this.#readRest(followed);
    this.#stores?.close();
  }

  /** The last chance until somebody opens the session again, so also during a pause. */
  async #readRest(followed: Followed): Promise<void> {
    await followed.reading;
    if (followed.next < followed.session.seq) await (followed.reading ??= this.#readOn(followed));
    if (!followed.isPlaced && !this.#hasNoPlaces) await this.#placeLate(followed);
  }

  /** The harness can still be writing the log of a session that it lets go of. */
  async #placeLate(followed: Followed): Promise<void> {
    const { id } = followed.session;
    try {
      for (let look = 0; look < LAST_LOOKS; look += 1) {
        if (this.#stores?.peek(id) === undefined) return;
        this.#place(followed, await this.#logOf(id));
        if (followed.isPlaced) return;
        await new Promise((resolve) => setTimeout(resolve, LOOK_EVERY_MS));
      }
      // Another kind of store than files. Every further session would wait in vain.
      this.#hasNoPlaces = true;
    } catch {
      // Without the note, the sidecar is kept.
    }
  }

  #open(): SidecarStores {
    this.#stores ??= new SidecarStores({ dir: this.#deps.dir, stemOf, busyTimeoutMs: BUSY_MS });
    return this.#stores;
  }

  #sidecar(sessionId: string): LcmStore {
    return this.#open().for(sessionId);
  }

  /** One transaction per page: each one costs a write to the disk that is waited for. */
  #store(sessionId: string, entries: readonly IngestibleEntry[]): void {
    const store = this.#sidecar(sessionId);
    const missing = entries.filter((entry) => !store.hasEntry(entry.entryId));
    if (missing.length > 0) store.transaction(() => ingestEntries(store, missing));
  }

  /** The log is right about what was said. A message that it does not have was lost with
   * a crash of the harness, or belongs to an older session of the same name. It stays
   * readable, but counts as taken back: no summary may tell of it.
   *
   * This is the only reason for that mark here, so one that the log has loses it. Whoever
   * marks messages for another reason has to note which, or the next start undoes it. */
  #compare({ session, entries }: Followed): void {
    const store = this.#stores?.peek(session.id);
    // What this version cannot read is not gone.
    if (store === undefined || entries.problems.size > 0) return;
    const marks = store.entryMarks();
    const imported = importedInto(store);
    const gone = marks.filter(
      ({ entryId, removed }) => !removed && !entries.has(entryId) && !imported.has(entryId),
    );
    const back = marks.filter(({ entryId, removed }) => removed && entries.has(entryId));
    store.setRemoved(
      gone.map((mark) => mark.entryId),
      Date.now(),
    );
    store.setRemoved(
      back.map((mark) => mark.entryId),
      null,
    );
  }

  async #inherit({ session, inherited }: Followed): Promise<void> {
    const store = this.#stores?.peek(session.id);
    if (!session.header.isSeeded || store === undefined || !hasToInherit(store)) return;
    const { parentSession } = session.header;
    const stores = this.#open();
    const parentPath = parentSession === undefined ? undefined : stores.pathFor(parentSession);
    const path = stores.pathFor(session.id);
    try {
      await inherit(store, { dir: this.#deps.dir, path, parentPath }, inherited);
    } catch (error) {
      if (store.isClosed) return;
      this.#warnOnce(
        session.id,
        `The summaries of the session that it was forked from could not be taken over: ${errorText(error)}`,
      );
    }
  }

  /** Where the log lies, for `/lcm gc`. Without a note about that, a sidecar is kept. */
  async #logOf(sessionId: string): Promise<string | undefined> {
    try {
      return await this.#deps.sessions()?.logOf(sessionId);
    } catch {
      // The next reading asks again.
      return undefined;
    }
  }

  #place(followed: Followed, log: string | undefined): void {
    const { id } = followed.session;
    const store = this.#stores?.peek(id);
    if (log === undefined || store === undefined) return;
    noteLogPlace(store, id, this.#deps.sessions()?.id, log);
    followed.isPlaced = true;
  }

  /** Read up to the end of the log. False when that has to wait. */
  async #readAll(followed: Followed): Promise<boolean> {
    const { session, entries } = followed;
    while (followed.next < session.seq) {
      const end = Math.min(followed.next + PAGE_EVENTS, session.seq) as Session["seq"];
      // First the harness, then the sidecar. A crash in between must not leave a
      // message here that the session has lost.
      try {
        await this.#deps.flush(session);
      } catch (error) {
        // It can also be closing the session. Then the rest is read when it lets go of it.
        const isClosing = (error as Error).name === "SessionHandleClosedError";
        if (!isClosing && this.#deps.isOpen(session)) {
          this.#warnOnce(
            session.id,
            `Its messages cannot be stored now, because the harness itself cannot write the session: ${errorText(error)}`,
          );
        }
        this.#pause(followed);
        return false;
      }
      // While the harness ends, it can say so now, and not any more after the messages.
      const log = followed.isPlaced ? undefined : await this.#logOf(session.id);
      const events: readonly SessionEvent[] = await session.readEvents(followed.next, end);
      if (events.length === 0) throw new Error("the harness gave no events for its own log");
      const page = events.flatMap((event) => {
        const entry = entries.read(event);
        if (!followed.isCompared && !session.isOwnSeq(event.seq)) {
          if (entry !== undefined) followed.inherited.entryIds.push(entry.entryId);
          const text = checkpointTextOf(event);
          if (text !== undefined) followed.inherited.checkpoints.push(text);
        }
        return entry ?? [];
      });
      if (page.length > 0) this.#store(session.id, page);
      this.#place(followed, log);
      followed.next = (followed.next + events.length) as Session["seq"];
      await nextTurn();
    }
    return true;
  }

  async #readOn(followed: Followed): Promise<void> {
    const { session, entries } = followed;
    try {
      // The session is not there yet while the harness announces it.
      await nextTurn();
      // Again as long as something was said while this waited.
      while (!followed.isCompared || followed.next < session.seq) {
        if (!(await this.#readAll(followed))) return;
        if (followed.isCompared) continue;
        this.#compare(followed);
        await this.#inherit(followed);
        followed.isCompared = true;
      }
      followed.failures = 0;
      for (const problem of entries.problems) this.#warnOnce(session.id, problem);
    } catch (error) {
      // The place in the log is kept, so nothing is missing once it works again.
      this.#pause(followed);
      this.#warnOnce(session.id, `Its messages cannot be stored now: ${errorText(error)}`);
    } finally {
      // In the same step as the last look at the log, or an event in between is missed.
      followed.reading = undefined;
    }
  }

  #pause(followed: Followed): void {
    const pause = Math.min(FIRST_PAUSE_MS * 2 ** followed.failures, LONGEST_PAUSE_MS);
    followed.failures += 1;
    followed.pausedUntil = Date.now() + pause;
  }

  #warnOnce(sessionId: string, problem: string): void {
    const text = `Session ${sessionId}: ${problem}`;
    if (this.#warned.has(text)) return;
    this.#warned.add(text);
    this.#deps.warn(text, sessionId);
  }
}

function importedInto(store: LcmStore): ReadonlySet<string> {
  return new Set(JSON.parse(store.note(IMPORTED) ?? "[]") as string[]);
}

function follow(session: Session): Followed {
  return {
    session,
    next: 0 as Session["seq"],
    entries: entryReader(),
    isCompared: false,
    isPlaced: false,
    inherited: { entryIds: [], checkpoints: [] },
    reading: undefined,
    failures: 0,
    pausedUntil: 0,
  };
}

function nextTurn(): Promise<void> {
  return new Promise((resolve) => setImmediate(resolve));
}
