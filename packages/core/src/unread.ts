/** What a summary does not tell, because its summarizer did not get to read it. The engine
 * writes that into the summary itself. A model that reads the summary would otherwise take
 * it for everything that was said. */

export interface UnreadPart {
  entryId: string;
  /** Characters that no summarizer has read, out of all. */
  missing: number;
  total: number;
  /** Where to read on. Absent when the stored form has other places than the text. */
  offset?: number;
}

/** The parts that a text names, and those that it only counts. */
export interface Unread {
  parts: UnreadPart[];
  more: { messages: number; missing: number };
}

/** Each line costs about 50 tokens of the budget. */
const NAMED = 5;

const NAMED_LINE =
  /^\[lcm:not-read ([\d,]+) of ([\d,]+) characters: lcm_expand\(entry_id: "(.*?)"(?:, char_offset: (\d+))?\) reads the rest\]$/;
const MORE_LINE = /^\[lcm:not-read ([\d,]+) characters of (\d+) more messages: /;

const written = (value: number): string => value.toLocaleString("en-US");
const read = (value: string | undefined): number => Number((value ?? "").replaceAll(",", ""));

/** The lines at the end of a stored summary, taken off. */
export function splitUnread(text: string): { text: string; unread: Unread } {
  const lines = text.split("\n");
  const parts: UnreadPart[] = [];
  const more = { messages: 0, missing: 0 };
  let end = lines.length;
  for (; end > 0; end -= 1) {
    const line = lines[end - 1] ?? "";
    const named = NAMED_LINE.exec(line);
    const counted = MORE_LINE.exec(line);
    if (named) {
      parts.unshift({
        entryId: named[3] ?? "",
        missing: read(named[1]),
        total: read(named[2]),
        ...(named[4] === undefined ? {} : { offset: read(named[4]) }),
      });
    } else if (counted) {
      more.missing += read(counted[1]);
      more.messages += read(counted[2]);
    } else break;
  }
  const isNone = end === lines.length;
  return {
    text: isNone ? text : lines.slice(0, end).join("\n").trimEnd(),
    unread: { parts, more },
  };
}

/** What several summaries do not tell. */
export function joinUnread(all: readonly Unread[]): Unread {
  return {
    parts: all.flatMap(({ parts }) => parts),
    more: {
      messages: all.reduce((sum, { more }) => sum + more.messages, 0),
      missing: all.reduce((sum, { more }) => sum + more.missing, 0),
    },
  };
}

/** The text with a line for each of the largest parts, and one for the others together. */
export function withUnread(text: string, { parts, more }: Unread): string {
  const largest = new Set(parts.toSorted((a, b) => b.missing - a.missing).slice(0, NAMED));
  const lines = parts
    .filter((part) => largest.has(part))
    .map(({ missing, total, entryId, offset }) => {
      const place = offset === undefined ? "" : `, char_offset: ${offset}`;
      return `[lcm:not-read ${written(missing)} of ${written(total)} characters: lcm_expand(entry_id: "${entryId}"${place}) reads the rest]`;
    });
  const others = parts.filter((part) => !largest.has(part));
  const messages = more.messages + others.length;
  const missing = others.reduce((sum, part) => sum + part.missing, more.missing);
  if (messages > 0) {
    lines.push(
      `[lcm:not-read ${written(missing)} characters of ${messages} more messages: lcm_describe(id) names the summaries under this one, and those name them]`,
    );
  }
  return lines.length === 0 ? text : `${text}\n\n${lines.join("\n")}`;
}
