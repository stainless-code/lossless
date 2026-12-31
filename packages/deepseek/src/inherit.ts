/** Gives a session that was forked from another one the summaries of what it inherited.
 * Forks, side chats and some subagents begin with a copy of the other conversation, with
 * the same message ids. That copy can name our summaries by their ids, and here those
 * would be missing, or worse: be the ids of other summaries later on.
 *
 * An ordinary fork does not say where it comes from. So another sidecar counts as the
 * origin only when it proves it: it holds each inherited message with the same text, and
 * it has written the inherited checkpoint itself. */

import { closeUnused, type AdoptedSummary, LcmStore, listSidecarRefs } from "lossless-core";

import { isOurs, markAsOurs } from "./coverage.ts";

export interface Inherited {
  /** The stored messages of the copy. */
  readonly entryIds: readonly string[];
  /** The texts of its checkpoints, the oldest first. */
  readonly checkpoints: readonly string[];
}

/** Sidecars to ask, the newest first. Reading more would take too long. */
const MOST_ASKED = 300;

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
  const hasOwn = store.allSummaries().length > 0;
  if (!hasOwn && inherited.entryIds.length > 0) {
    for (const path of paths.slice(0, MOST_ASKED)) {
      const found = summariesFrom(path, store, inherited);
      if (found !== undefined && !store.isClosed) {
        store.transaction(() => {
          store.adoptSummaries(found.summaries);
          for (const text of found.checkpoints) markAsOurs(store, text);
          store.setNote(NOTE, path);
        });
        return { from: path, summaries: found.summaries.length };
      }
      // The harness gets its turn between two files.
      await new Promise((resolve) => setImmediate(resolve));
      if (store.isClosed) return { from: undefined, summaries: 0 };
    }
  }
  // The copy can still name summaries. Their ids must never mean something else here.
  store.transaction(() => {
    store.reserveSummaryIds(Math.max(0, ...inherited.checkpoints.flatMap(namedIds)));
    store.setNote(NOTE, "");
  });
  return { from: undefined, summaries: 0 };
}

function namedIds(text: string): number[] {
  return [...text.matchAll(/\[lcm:summary #(\d+)/g)].map((match) => Number(match[1]));
}

/** What this sidecar has of the inherited messages, or undefined when it is not proven
 * to be the origin. */
function summariesFrom(
  path: string,
  store: LcmStore,
  { entryIds, checkpoints }: Inherited,
): { summaries: AdoptedSummary[]; checkpoints: string[] } | undefined {
  let source: LcmStore | undefined;
  try {
    source = new LcmStore(path, { queryOnly: true });
    if (source.rowsOf(entryIds).size !== new Set(entryIds).size) return undefined;
    const written = checkpoints.filter((text) => isOurs(source!, text));
    const lastNamed = checkpoints.findLast((text) => namedIds(text).length > 0);
    if (lastNamed !== undefined && !written.includes(lastNamed)) return undefined;
    const summaries = eligible(source, store, new Set(entryIds));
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
 * both stores. */
function eligible(
  source: LcmStore,
  store: LcmStore,
  inherited: ReadonlySet<string>,
): AdoptedSummary[] {
  const messages = new Map(source.allMessages().map((message) => [message.id, message]));
  const texts = new Map(store.allMessages().map((message) => [message.entryId, message]));
  const isShared = (row: number): boolean => {
    const message = messages.get(row);
    if (message === undefined || message.removedAt !== undefined) return false;
    const here = texts.get(message.entryId);
    return (
      inherited.has(message.entryId) &&
      here !== undefined &&
      here.removedAt === undefined &&
      here.text === message.text
    );
  };
  return source
    .allSummaries()
    .filter((node) => {
      const rows = source.coveredMessageIds(node.id);
      return rows.length > 0 && rows.every(isShared);
    })
    .map(({ createdAt: _createdAt, thoroughTokens: _thoroughTokens, ...node }) => {
      const { messages: rows, summaries } = source.summarySources(node.id);
      return Object.assign(node, {
        messageEntryIds: rows.map((row) => messages.get(row)!.entryId),
        childSummaryIds: summaries,
      });
    });
}
