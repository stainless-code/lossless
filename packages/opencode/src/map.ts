/** Turning the host's stored history back into the entries the sidecar
 * already holds. Every id below is the id the mirror wrote for that part, so a
 * span built from these entries names rows that exist and re-ingesting it
 * dedupes instead of doubling the history. The map is pure: no store, no host
 * call, and no clock. */

import type { AlignedEntry, AssemblyMsg, IngestibleEntry, LcmRole } from "lossless-core";

import type { SessionMessageInfo } from "./host.ts";
import { toolText } from "./ingest.ts";

/** One aligned entry per user or assistant message, the wrapper messages a
 * context projection can hand to the host, the stored message each wrapper came
 * from, and the two facts the projection reads off the stored history: the
 * input the last assistant request paid for, and whether a host checkpoint sits
 * in the history. */
export interface StoredEntries {
  readonly entries: AlignedEntry[];
  /** The rows the mirror stores for each entry, by its id and in the order of
   * the session. An answer that is still being written has none yet. */
  readonly rows: ReadonlyMap<string, readonly IngestibleEntry[]>;
  readonly raw: AssemblyMsg[];
  readonly sources: Map<AssemblyMsg, SessionMessageInfo>;
  /** Stored messages the mirror does not turn into an entry (synthetic notes,
   * skill and shell records, location switches, empty prompts). They still
   * appear in the outgoing draft, so alignment skips them by id instead of
   * treating them as a mismatch. */
  readonly hostOnly: ReadonlySet<string>;
  /** For each entry index, the first host-only message id since the previous
   * entry. A checkpoint that keeps from that entry should start at this
   * message instead, or the instruction between them is in neither the summary
   * nor the retained tail. */
  readonly hostOnlyBefore: ReadonlyMap<number, string>;
  /** `tokens.input + tokens.cache.read` of the last assistant message, or
   * undefined when that message carries no readable usage record. */
  readonly tokens?: number;
  /** The assistant message `tokens` was read from. */
  readonly answerID?: string;
  /** The history holds a compaction checkpoint, which changes what the outgoing
   * request contains without adding a message this map can align. */
  readonly hostCheckpoint: boolean;
  /** The checkpoint this adapter wrote, when the stored history begins with one
   * and its marker validates. A native or unmarked checkpoint leaves this
   * undefined even though `hostCheckpoint` is true. */
  readonly checkpoint?: StoredCheckpoint;
  /** The compaction that the host is making now. */
  readonly runningID?: string;
  /** The text of the last compaction, whoever wrote it. Absent when it has none, as a
   * window of the provider. */
  readonly summary?: StoredSummary;
}

export interface StoredSummary {
  readonly text: string;
  /** The compaction message that holds it. */
  readonly messageID: string;
  /** The first message that the host kept as it was. */
  readonly keepID?: string;
  /** How much of a text of ours is an older one that we put in front of it. */
  readonly front?: {
    readonly chars: number;
    readonly keptFrom: string;
    readonly isOurs: boolean;
    /** The sidecar had every message before it. */
    readonly isWhole: boolean;
  };
}

/** The marker a compaction hook leaves on the checkpoint message it wrote. It
 * is how the next context hook tells its own boundary from the host's, without
 * trusting the summary text. */
export interface StoredCheckpoint {
  /** The stored compaction message id: the outgoing checkpoint carries it too. */
  readonly messageID: string;
  /** The frontier nodes the checkpoint rendered, oldest first. */
  readonly summaryIds: readonly number[];
  /** Stored entries the checkpoint replaced. */
  readonly cutCount: number;
  /** Stable identity of this checkpoint: a digest of the summary it stored. */
  readonly marker: string;
}

/** Parts inside one message stay distinct lines, so a message that mixed text
 * and tool calls replays in the order the model saw it. */
const PART_SEPARATOR = "\n\n";

interface Part {
  readonly entryId: string;
  readonly role: LcmRole;
  readonly text: string;
}

export function storedEntries(
  sessionID: string,
  messages: readonly SessionMessageInfo[],
): StoredEntries {
  const entries: AlignedEntry[] = [];
  const rows = new Map<string, readonly IngestibleEntry[]>();
  const raw: AssemblyMsg[] = [];
  const sources = new Map<AssemblyMsg, SessionMessageInfo>();
  const hostOnly = new Set<string>();
  const hostOnlyBefore = new Map<number, string>();
  let pendingHostOnly: string | undefined;
  let notes: Part[] = [];
  let runningID: string | undefined;
  let hostCheckpoint = false;
  let tokens: number | undefined;
  let answerID: string | undefined;
  const first = messages[0];
  const checkpoint = first === undefined ? undefined : checkpointOf(first);
  const summary = first === undefined ? undefined : summaryOf(first);
  for (const message of messages) {
    // A running compaction is the boundary the host is about to fill, not one
    // that changes the request yet; a failed one left the history untouched.
    if (
      message.type === "compaction" &&
      message.status !== "running" &&
      message.status !== "failed"
    ) {
      hostCheckpoint = true;
    }
    if (message.type === "compaction" && message.status === "running") runningID = message.id;
    const note = noteOf(sessionID, message);
    if (note !== undefined) notes.push(note);
    // Only the newest assistant message speaks for the current context. An
    // older record describes a smaller history and would compact late.
    if (message.type === "assistant") {
      tokens = assistantInputTokens(message);
      answerID = message.id;
    }
    const parts = messageParts(sessionID, message);
    const last = parts[parts.length - 1];
    // A message the mirror stored nothing for (an empty prompt, a synthetic
    // note, a skill or shell record) has no span to name. It is still in the
    // outgoing draft, so remember its id and let alignment skip it.
    if (last === undefined) {
      hostOnly.add(message.id);
      pendingHostOnly ??= message.id;
      continue;
    }
    if (pendingHostOnly !== undefined) {
      hostOnlyBefore.set(entries.length, pendingHostOnly);
      pendingHostOnly = undefined;
    }
    const text = parts.map((part) => part.text).join(PART_SEPARATOR);
    const wrapper: AssemblyMsg = { role: message.type, content: text };
    entries.push({ entryId: last.entryId, role: message.type, text });
    const timestamp = message.time?.created ?? Date.now();
    const own = [...notes, ...(isOpen(message) ? [] : parts)];
    notes = [];
    rows.set(
      last.entryId,
      own.map((part) => ({ ...part, timestamp })),
    );
    raw.push(wrapper);
    sources.set(wrapper, message);
  }
  // What comes after the last message goes with it.
  const end = entries.at(-1)?.entryId;
  if (end !== undefined && notes.length > 0) {
    const timestamp = Date.now();
    rows.set(end, [...(rows.get(end) ?? []), ...notes.map((part) => ({ ...part, timestamp }))]);
  }
  return {
    entries,
    rows,
    raw,
    sources,
    hostOnly,
    hostOnlyBefore,
    hostCheckpoint,
    ...(tokens === undefined ? {} : { tokens }),
    ...(answerID === undefined ? {} : { answerID }),
    ...(checkpoint === undefined ? {} : { checkpoint }),
    ...(summary === undefined ? {} : { summary }),
    ...(runningID === undefined ? {} : { runningID }),
  };
}

/** What the host sends to the model beside the conversation: an instruction that a plugin
 * or the host has put in, a skill, a shell command of the user. It is no entry, since the
 * outgoing request keeps it apart, but it is stored with the next one. A compaction drops
 * it with the messages around it, so a summary has to tell of it too. */
function noteOf(sessionID: string, message: SessionMessageInfo): Part | undefined {
  const record = message as unknown as Record<string, unknown>;
  const said = (value: unknown): string => (typeof value === "string" ? value : "");
  const skill = (one: Record<string, unknown>): string =>
    said(one["text"]) === "" ? "" : `[skill ${said(one["name"])}]\n${said(one["text"])}`;
  let text = "";
  if (message.type === "synthetic") text = said(message.text);
  else if (message.type === "skill") text = skill(record);
  else if (message.type === "user" && Array.isArray(record["skills"])) {
    text = (record["skills"] as Array<Record<string, unknown>>)
      .map(skill)
      .filter(Boolean)
      .join("\n\n");
  } else if (message.type === "shell" && message.metadata?.["background"] !== true) {
    const { output } = (record["output"] ?? {}) as { output?: unknown };
    if (said(record["command"]) !== "") text = `$ ${said(record["command"])}\n${said(output)}`;
  } else if (message.type === "location-switched") {
    const { directory } = (record["location"] ?? {}) as { directory?: unknown };
    if (said(directory) !== "") text = `The working directory is now ${said(directory)}.`;
  }
  if (text.trim() === "") return undefined;
  return { entryId: `${sessionID}:note:${message.id}`, role: "custom", text };
}

export function isNote(entryId: string): boolean {
  return entryId.includes(":note:");
}

function summaryOf(message: SessionMessageInfo): StoredSummary | undefined {
  if (message.type !== "compaction" || message.native !== undefined || !message.summary) {
    return undefined;
  }
  if (message.status === "running" || message.status === "failed") return undefined;
  const { keepID, front } = message.metadata ?? {};
  const { chars, keptFrom, isOurs, isWhole } = (front ?? {}) as Record<string, unknown>;
  return {
    text: message.summary,
    messageID: message.id,
    ...(typeof keepID === "string" ? { keepID } : {}),
    ...(typeof chars === "number" && typeof keptFrom === "string"
      ? { front: { chars, keptFrom, isOurs: isOurs === true, isWhole: isWhole === true } }
      : {}),
  };
}

/** An answer the host is still writing. Its text would be stored half finished,
 * and a stored row is never replaced. */
function isOpen(message: SessionMessageInfo): boolean {
  return (
    message.type === "assistant" &&
    message.time !== undefined &&
    message.time.completed === undefined &&
    message.finish === undefined &&
    message.error === undefined
  );
}

/** A checkpoint this adapter wrote carries a marker this validates field by
 * field. Anything else (a native window, an older summary, a hand-edited
 * marker) reads as absent, and the projection then fails closed. The history
 * starts at the newest completed compaction, so only the first message can be
 * the one the outgoing request begins with. */
function checkpointOf(message: SessionMessageInfo): StoredCheckpoint | undefined {
  if (message.type !== "compaction") return undefined;
  if (message.status === "running" || message.status === "failed") return undefined;
  const metadata = message.metadata;
  if (typeof metadata !== "object" || metadata === null) return undefined;
  if (metadata.lcm !== true) return undefined;
  const rawIds = metadata.summaryIds;
  if (!Array.isArray(rawIds) || rawIds.length === 0) return undefined;
  const summaryIds: number[] = [];
  for (const id of rawIds as readonly unknown[]) {
    if (typeof id !== "number" || !Number.isInteger(id) || id <= 0) return undefined;
    summaryIds.push(id);
  }
  const cutCount = metadata.cutCount;
  if (typeof cutCount !== "number" || !Number.isInteger(cutCount) || cutCount < 0) {
    return undefined;
  }
  const marker = metadata.checkpoint;
  if (typeof marker !== "string" || marker.length === 0) return undefined;
  return { messageID: message.id, summaryIds, cutCount, marker };
}

/** What the request behind one assistant message paid to read: its input plus
 * the cache reads that did not count as fresh input. The host stores this in the
 * message's own usage record, and a malformed record reads as absent so the
 * projection falls back to the estimator instead of trusting a NaN. */
function assistantInputTokens(message: SessionMessageInfo): number | undefined {
  const tokens = message.tokens;
  if (typeof tokens !== "object" || tokens === null) return undefined;
  const record = tokens as { readonly input?: unknown; readonly cache?: unknown };
  if (!finiteNonNegative(record.input)) return undefined;
  const cache =
    typeof record.cache === "object" && record.cache !== null
      ? (record.cache as { readonly read?: unknown })
      : undefined;
  if (cache?.read === undefined) return record.input;
  if (!finiteNonNegative(cache.read)) return undefined;
  return record.input + cache.read;
}

function finiteNonNegative(value: unknown): value is number {
  return typeof value === "number" && Number.isFinite(value) && value >= 0;
}

/** Only raw branch messages: agent and model switches, compaction summaries,
 * system updates, synthetic notes, skill and shell records all sit outside the
 * conversation the summarizer may rewrite. */
function messageParts(sessionID: string, message: SessionMessageInfo): Part[] {
  if (message.type === "user") return userParts(sessionID, message);
  if (message.type === "assistant") return assistantParts(sessionID, message);
  return [];
}

function userParts(sessionID: string, message: SessionMessageInfo): Part[] {
  const text = userText(message);
  if (text.trim().length === 0) return [];
  return [{ entryId: `${sessionID}:prompt:${message.id}`, role: "user", text }];
}

/** The same rendering `userEntry` stores, attachments included, so the span
 * entry and the mirrored row describe the same prompt. */
function userText(message: SessionMessageInfo): string {
  const text = typeof message.text === "string" ? message.text : "";
  const files = message.files ?? [];
  const names = attachmentNames(files);
  if (names.length > 0) return `${text}\n[attachments: ${names.join(", ")}]`;
  return files.length > 0 ? `${text}\n[attachments: ${files.length}]` : text;
}

function attachmentNames(files: readonly unknown[] | undefined): string[] {
  const names: string[] = [];
  for (const file of files ?? []) {
    if (typeof file !== "object" || file === null) continue;
    const record = file as {
      readonly name?: unknown;
      readonly uri?: unknown;
      readonly source?: unknown;
    };
    const name =
      typeof record.name === "string"
        ? record.name
        : typeof record.uri === "string"
          ? record.uri
          : uriOfSource(record.source);
    if (name !== undefined && name.length > 0) names.push(name);
  }
  return names;
}

function uriOfSource(source: unknown): string | undefined {
  if (typeof source !== "object" || source === null) return undefined;
  const record = source as { readonly type?: unknown; readonly uri?: unknown };
  return record.type === "uri" && typeof record.uri === "string" ? record.uri : undefined;
}

function assistantParts(sessionID: string, message: SessionMessageInfo): Part[] {
  const parts: Part[] = [];
  // The bus ordinals text parts as they start, so an empty text part still
  // advances the number even though the mirror stored no row for it.
  let textOrdinal = 0;
  for (const part of message.content ?? []) {
    if (typeof part !== "object" || part === null) continue;
    const record = part as { readonly type?: unknown; readonly text?: unknown };
    if (record.type === "text") {
      const ordinal = textOrdinal++;
      if (typeof record.text !== "string" || record.text.trim().length === 0) continue;
      parts.push({
        entryId: `${sessionID}:text:${message.id}:${ordinal}`,
        role: "assistant",
        text: record.text,
      });
      continue;
    }
    if (record.type === "tool") {
      const tool = toolPart(sessionID, message.id, part);
      if (tool !== undefined) parts.push(tool);
    }
  }
  return parts;
}

/** A tool call the host finished. Streaming and running calls have no mirrored
 * row yet, so they stay out until the result lands. */
function toolPart(sessionID: string, messageID: string, part: unknown): Part | undefined {
  if (typeof part !== "object" || part === null) return undefined;
  const record = part as {
    readonly id?: unknown;
    readonly name?: unknown;
    readonly state?: unknown;
  };
  if (typeof record.id !== "string" || record.id.length === 0) return undefined;
  if (typeof record.name !== "string") return undefined;
  if (typeof record.state !== "object" || record.state === null) return undefined;
  const state = record.state as {
    readonly status?: unknown;
    readonly input?: unknown;
    readonly content?: unknown;
    readonly error?: unknown;
  };
  const text =
    state.status === "completed"
      ? toolText(record.name, state.input, {
          status: "completed",
          result: { content: state.content },
        })
      : state.status === "error"
        ? toolText(record.name, state.input, { status: "error", error: state.error })
        : undefined;
  if (text === undefined || text.trim().length === 0) return undefined;
  return { entryId: `${sessionID}:tool:${messageID}:${record.id}`, role: "toolResult", text };
}
