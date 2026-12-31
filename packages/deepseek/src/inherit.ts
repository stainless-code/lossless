/** Gives a session that was forked from another one the summaries of what it inherited.
 * Forks, side chats and some subagents begin with a copy of the other conversation, with
 * the same message ids. That copy can name our summaries by their ids, and here those
 * would be missing, or worse: be the ids of other summaries later on.
 *
 * An ordinary fork does not say where it comes from. So another sidecar counts as the
 * origin only when it proves it: it holds each inherited message with the same text, and
 * it has written the inherited checkpoint itself. */

import {
  closeUnused,
  type AdoptedSummary,
  hasEntryIn,
  LcmStore,
  listSidecarRefs,
} from "lossless-core";

import { isOurs, markAsOurs } from "./coverage.ts";

export interface Inherited {
  /** The stored messages of the copy. */
  readonly entryIds: readonly string[];
  /** The texts of its checkpoints, the oldest first. */
  readonly checkpoints: readonly string[];
}

/** Time to look for the origin. It is spent in small steps, but the first request of the
 * copy can already need the summaries. */
const LOOK_MS = 2_000;
/** Messages that are compared in one step. */
const STEP = 200;

const NOTE = "inherited";

/** Whether this store has still to look for what it inherited. */
export function hasToInherit(store: LcmStore): boolean {
  return store.note(NOTE) === undefined;
}

export async function inherit(
  store: LcmStore,
  own: { readonly dir: string; readonly path: string; readonly parentPath: string | undefined },
  inherited: Inherited,
): Promise<{ from: string | undefined; summaries: number }> {
  const others = listSidecarRefs(own.dir, { excludePath: own.path }).map((ref) => ref.path);
  const paths = [
    ...others.filter((path) => path === own.parentPath),
    ...others.filter((path) => path !== own.parentPath),
  ];
  const last = inherited.entryIds.at(-1);
  if (store.allSummaries().length === 0 && last !== undefined) {
    const until = Date.now() + LOOK_MS;
    for (const path of paths) {
      // Most of them can be told apart by one message.
      if (hasEntryIn(path, last)) {
        const summaries = await adoptFrom(path, store, inherited);
        if (store.isClosed) return { from: undefined, summaries: 0 };
        if (summaries !== undefined) return { from: path, summaries };
      }
      await nextTurn();
      if (store.isClosed) return { from: undefined, summaries: 0 };
      if (Date.now() > until) break;
    }
  }
  // The copy can still name summaries. Their ids must never mean something else here.
  store.transaction(() => {
    store.reserveSummaryIds(Math.max(0, ...inherited.checkpoints.flatMap(namedIds)));
    store.setNote(NOTE, "");
  });
  return { from: undefined, summaries: 0 };
}

/** Take over what this sidecar has by now, also when that was done before and it has more
 * since. Undefined when it is not proven to be the origin, or has nothing. */
export async function adoptFrom(
  path: string,
  store: LcmStore,
  inherited: Inherited,
): Promise<number | undefined> {
  const found = await summariesFrom(path, store, inherited);
  if (found === undefined || store.isClosed) return undefined;
  store.transaction(() => {
    store.adoptSummaries(found.summaries);
    for (const text of found.checkpoints) markAsOurs(store, text);
    store.setNote(NOTE, path);
  });
  return found.summaries.length;
}

function nextTurn(): Promise<void> {
  return new Promise((resolve) => setImmediate(resolve));
}

function namedIds(text: string): number[] {
  return [...text.matchAll(/\[lcm:summary #(\d+)/g)].map((match) => Number(match[1]));
}

/** Whether every summary that a text names is this one here. The harness can quote ours in
 * its own summary. A store that merely has the same numbers does not have the same ones. */
function namesOnly(source: LcmStore, text: string): boolean {
  const whole = /\[lcm:summary #(\d+) depth (\d+) span (\S+?)\.\.(\S+)\]/g;
  const isSame = [...text.matchAll(whole)].every(([, id, depth, first, last]) => {
    const node = source.getSummary(Number(id));
    return (
      node?.depth === Number(depth) && node.firstEntryId === first && node.lastEntryId === last
    );
  });
  return isSame && namedIds(text).every((id) => source.getSummary(id) !== undefined);
}

/** What this sidecar has of the inherited messages, or undefined when it is not proven
 * to be the origin. */
async function summariesFrom(
  path: string,
  store: LcmStore,
  { entryIds, checkpoints }: Inherited,
): Promise<{ summaries: AdoptedSummary[]; checkpoints: string[] } | undefined> {
  let source: LcmStore | undefined;
  try {
    source = new LcmStore(path, { queryOnly: true });
    if (source.rowsOf(entryIds).size !== new Set(entryIds).size) return undefined;
    const written = checkpoints.filter((text) => isOurs(source!, text));
    if (!checkpoints.every((text) => written.includes(text) || namesOnly(source!, text))) {
      return undefined;
    }
    // Only quotes would be no proof.
    if (written.length === 0 && checkpoints.some((text) => namedIds(text).length > 0)) {
      return undefined;
    }
    const summaries = await eligible(source, store, new Set(entryIds));
    const ids = new Set(summaries.map((one) => one.id));
    if (!written.flatMap(namedIds).every((id) => ids.has(id))) return undefined;
    return summaries.length === 0 ? undefined : { summaries, checkpoints: written };
  } catch {
    // Not a sidecar of this version, or a damaged one.
    return undefined;
  } finally {
    if (source !== undefined) closeUnused(path, source);
  }
}

/** The summaries that tell only of inherited messages, each of which reads the same in
 * both stores. A long conversation is compared a few messages at a time, so that the
 * harness goes on and the texts do not pile up. */
async function eligible(
  source: LcmStore,
  store: LcmStore,
  inherited: ReadonlySet<string>,
): Promise<AdoptedSummary[]> {
  const nodes = source.allSummaries();
  const covered = new Map<number, readonly number[]>();
  for (const [place, node] of nodes.entries()) {
    covered.set(node.id, source.coveredMessageIds(node.id));
    if (place % STEP === STEP - 1) await nextTurn();
  }
  const rows = [...new Set([...covered.values()].flat())];
  /** The id in the log for each message that both have. */
  const shared = new Map<number, string>();
  for (let start = 0; start < rows.length && !store.isClosed; start += STEP) {
    const there = source.messagesByIds(rows.slice(start, start + STEP));
    const places = store.rowsOf(there.map((message) => message.entryId));
    const here = new Map(
      store.messagesByIds([...places.values()]).map((message) => [message.entryId, message]),
    );
    for (const message of there) {
      const own = here.get(message.entryId);
      const isShared =
        inherited.has(message.entryId) &&
        message.removedAt === undefined &&
        own !== undefined &&
        own.removedAt === undefined &&
        own.text === message.text;
      if (isShared) shared.set(message.id, message.entryId);
    }
    await nextTurn();
  }
  return nodes
    .filter((node) => {
      const messages = covered.get(node.id) ?? [];
      return messages.length > 0 && messages.every((row) => shared.has(row));
    })
    .map(({ createdAt: _createdAt, thoroughTokens: _thoroughTokens, ...node }) => {
      const { messages, summaries } = source.summarySources(node.id);
      return Object.assign(node, {
        messageEntryIds: messages.map((row) => shared.get(row)!),
        childSummaryIds: summaries,
      });
    });
}
