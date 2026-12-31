/** What a summary does not tell, because its summarizer did not get to read it. The engine
 * writes that into the summary itself. A model that reads the summary would otherwise take
 * it for everything that was said. */

export interface UnreadPart {
  entryId: string;
  /** The characters that no summarizer has read: from the first of these to before the
   * second, out of all. */
  from: number;
  to: number;
  total: number;
  /** Where to read on. Absent when the stored form has other places than the text. */
  offset?: number;
}

/** The parts that a text names, and those that it only counts. */
export interface Unread {
  parts: UnreadPart[];
  more: { messages: number; missing: number };
}

/** Of a tool result that is too long, this share is read from its end. What came of it
 * stands there: the error, the last test, the result. */
const END_SHARE = 1 / 3;

/** What a summarizer gets of a message, and what it does not get. */
export function clipSource(
  text: string,
  { entryId, role }: { entryId: string; role: string },
  maxChars: number,
): { text: string; unread?: UnreadPart } {
  if (text.length <= maxChars) return { text };
  const end = role === "toolResult" ? Math.floor(maxChars * END_SHARE) : 0;
  const from = maxChars - end;
  const to = text.length - end;
  const kept =
    end === 0
      ? `kept ${maxChars} of ${text.length} chars`
      : `kept the first ${from} and the last ${end} of ${text.length} chars`;
  const note = `[lcm:input-clipped ${entryId}: ${kept}, ${to - from} dropped from this summary's source; entry ${entryId} is stored verbatim and lcm_expand_query can read it]`;
  return {
    text: [text.slice(0, from), note, ...(end === 0 ? [] : [text.slice(to)])].join("\n\n"),
    unread: { entryId, from, to, total: text.length },
  };
}

/** Each line costs about 60 tokens of the budget. */
const NAMED = 5;

/** The one tool that every adapter has wherever it has summaries. The question is part of the
 * call, so that it can be made as it is. */
const NAMED_LINE =
  /^\[lcm:not-read characters ([\d,]+) to ([\d,]+) of ([\d,]+): lcm_expand_query\(\{"entry_id":("(?:[^"\\]|\\.)*"),(?:"char_offset":(\d+),)?"query":"rest","prompt":"[^"]*"\}\)\]$/;
const MORE_LINE = /^\[lcm:not-read ([\d,]+) characters of (\d+) more messages: /;

const inFull = (value: number): string => value.toLocaleString("en-US");
const read = (value: string | undefined): number => Number((value ?? "").replaceAll(",", ""));

/** A message with more than text is stored in another form, whose places are not those of
 * the text that was cut. */
export function withPlace(
  store: { messagesByIds(ids: readonly number[]): Array<{ payload?: string }> },
  message: number,
  part: UnreadPart,
): UnreadPart {
  const isPlain = store.messagesByIds([message])[0]?.payload === undefined;
  return isPlain ? { ...part, offset: part.from } : part;
}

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
        entryId: JSON.parse(named[4] ?? '""') as string,
        from: read(named[1]),
        to: read(named[2]),
        total: read(named[3]),
        ...(named[5] === undefined ? {} : { offset: read(named[5]) }),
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

/** The text with a line for each of the largest parts, and one for the others together. A
 * summarizer can have copied such a line, and only the ones that are given here count. */
export function withUnread(written: string, { parts, more }: Unread): string {
  const { text } = splitUnread(written);
  const missingIn = ({ from, to }: UnreadPart): number => to - from;
  const largest = new Set(parts.toSorted((a, b) => missingIn(b) - missingIn(a)).slice(0, NAMED));
  const lines = parts
    .filter((part) => largest.has(part))
    .map(({ from, to, total, entryId, offset }) => {
      const range = `characters ${inFull(from)} to ${inFull(to)}`;
      const prompt = `What do ${range} say?`;
      const call = JSON.stringify({
        entry_id: entryId,
        char_offset: offset,
        query: "rest",
        prompt,
      });
      return `[lcm:not-read ${range} of ${inFull(total)}: lcm_expand_query(${call})]`;
    });
  const others = parts.filter((part) => !largest.has(part));
  const messages = more.messages + others.length;
  const missing = others.reduce((sum, part) => sum + missingIn(part), more.missing);
  if (messages > 0) {
    lines.push(
      `[lcm:not-read ${inFull(missing)} characters of ${messages} more messages: lcm_expand_query with the number of this summary as summary_id reads them]`,
    );
  }
  return lines.length === 0 ? text : `${text}\n\n${lines.join("\n")}`;
}
