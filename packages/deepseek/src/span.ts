/** Which messages a checkpoint of the harness is about to stand for, told by its log. */

import type {} from "@deepseek-ai/dsh-compaction/types";
import type { RequestMessage } from "@deepseek-ai/dsh-llm";
import type { Session, SessionEvent } from "@deepseek-ai/dsh-session";
import type { IngestibleEntry } from "lossless-core";

import { entryOf, type ToolNames } from "./entries.ts";

export interface CheckpointSpan {
  /** A summary that somebody else wrote and what it stands for: the harness itself, when
   * the plugin was not there yet or could not answer. */
  readonly foreign: { readonly text: string; readonly entries: IngestibleEntry[] } | undefined;
  /** The messages after it, up to the end of the span. */
  readonly entries: IngestibleEntry[];
}

/** The span behind one request for a summary, or the reason why it cannot be told. The
 * harness replaces everything from the start of the conversation to the last message of
 * the request, also what it left out of the request or shortened in it. */
export function checkpointSpan(
  session: Session,
  events: readonly SessionEvent[],
  request: readonly RequestMessage[],
  isOurs: (summary: string) => boolean,
): CheckpointSpan | string {
  // The last one asks for the summary.
  const asked = request.slice(0, -1).filter((message) => message.role !== "system");
  const last = idOf(asked.at(-1));
  if (last === undefined) return "no-messages";
  const { nodes } = session.surface;
  const head = nodes.find((seq) => events[seq]?.type !== "system/message");
  const first = idOf(asked[0]);
  // Messages before the span would stay beside a checkpoint that tells of them too.
  if (first !== undefined && (head === undefined || first !== messageId(events[head]))) {
    return "not-from-the-start";
  }

  const { reach, foreign } = readLog(events, isOurs);
  const end = reach.get(last);
  if (end === undefined) return "unknown-message";
  for (const message of asked) {
    const id = idOf(message);
    if (id !== undefined && !reach.has(id)) return "unknown-message";
  }
  return spanUpTo(events, end, foreign);
}

/** Everything that a session has said so far, for a look ahead. */
export function wholeSpan(
  events: readonly SessionEvent[],
  isOurs: (summary: string) => boolean,
): CheckpointSpan {
  return spanUpTo(events, events.length, readLog(events, isOurs).foreign);
}

interface ForeignSummary {
  readonly text: string;
  /** The last event that it stands for. */
  readonly end: number;
}

interface Log {
  /** For each message, the last event that it stands for. */
  readonly reach: ReadonlyMap<string, number>;
  readonly foreign: ForeignSummary | undefined;
}

function readLog(events: readonly SessionEvent[], isOurs: (summary: string) => boolean): Log {
  const reach = new Map<string, number>();
  const summaries = new Map<number, string>();
  let foreign: ForeignSummary | undefined;
  for (const event of events) {
    if (event.type === "compaction/summary") {
      const texts = event.data.summary.map((block) => (block.type === "text" ? block.text : ""));
      summaries.set(event.seq, texts.join("\n"));
    }
    const id = messageId(event);
    if (id === undefined || reach.has(id)) continue;
    const op = (event as { surfaceOp?: unknown }).surfaceOp;
    if (op === "append") {
      reach.set(id, event.seq);
      continue;
    }
    const end = reach.get(messageId(events[(op as { endSeq: number }).endSeq]) ?? "");
    const sources = (event as { sourceEventSeqs?: readonly number[] }).sourceEventSeqs ?? [];
    const summary = sources.map((seq) => summaries.get(seq)).find((text) => text !== undefined);
    // Not a checkpoint. What it changed is unknown, so its messages stay as they are.
    if (end === undefined || summary === undefined) continue;
    reach.set(id, end);
    if (!isOurs(summary)) foreign = { text: summary, end };
  }
  return { reach, foreign };
}

function spanUpTo(
  events: readonly SessionEvent[],
  end: number,
  foreign: ForeignSummary | undefined,
): CheckpointSpan {
  const toolNames: ToolNames = new Map();
  const inForeign: IngestibleEntry[] = [];
  const entries: IngestibleEntry[] = [];
  for (const event of events) {
    if (event.seq > end) break;
    const entry = entryOf(event, toolNames);
    if (entry !== undefined) {
      (event.seq <= (foreign?.end ?? -1) ? inForeign : entries).push(entry);
    }
  }
  return {
    foreign: foreign === undefined ? undefined : { text: foreign.text, entries: inForeign },
    entries,
  };
}

function idOf(message: RequestMessage | undefined): string | undefined {
  return message !== undefined && "id" in message ? message.id : undefined;
}

function messageId(event: SessionEvent | undefined): string | undefined {
  switch (event?.type) {
    case "user/message":
      return event.data.id;
    case "assistant/message":
    case "developer/message":
    case "tool/result":
      return event.data.message.id;
    default:
      return undefined;
  }
}
