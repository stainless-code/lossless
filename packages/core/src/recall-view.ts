import { maskedFile, type FileDescriptor } from "./files.ts";
import { matchingOpenText } from "./open-text.ts";
import {
  compilePattern,
  type CompiledPattern,
  needsOwnProcess,
  PATTERN_DEADLINE_MS,
  PATTERN_PAGE_ROWS,
  PATTERN_PROCESS_CHARS,
  PATTERN_ROW_CHARS,
  scanRows,
  type PatternHit,
  type PatternScanOutcome,
  type ScannedRow,
} from "./pattern-scan.ts";
import { errorText } from "./redact.ts";
import { rankMatches, type Sight } from "./relevance.ts";
import {
  type GrepHit,
  type LcmStore,
  type RecallFilter,
  type StoredMessage,
  type SummaryNode,
} from "./store.ts";
import { hitOf, searchText, type TextSearch, withoutNot, wordsOf } from "./text-search.ts";
import { mechanicalToolNameOf } from "./util/summarizer-config.ts";

/**
 * Every view masks stored text with the injected `redact` before it is cut down
 * to its window, never after. A mask applied to an already truncated string
 * cannot see a value that straddles the cut, so it would leak the fragment.
 * Metadata built from ids, counts, and token costs is not text from the session
 * and is never masked.
 */

const MAX_LINE_CHARS = 400;
/** What one answer to the model holds at most, about. */
export const RESULT_BUDGET_CHARS = 30_000;
export const GREP_PAGE_HITS = 20;

export type ViewResult =
  | { ok: true; text: string; details: Record<string, unknown> }
  | { ok: false; text: string };

const LCM_ROLES = ["user", "assistant", "toolResult", "custom"] as const;

type GrepFilter = {
  role?: (typeof LCM_ROLES)[number];
  dateStart?: number;
  dateEnd?: number;
  toolName?: string;
};

function grepFilterProblem(filter: GrepFilter): string | undefined {
  if (filter.role !== undefined && !LCM_ROLES.includes(filter.role)) {
    return `Unknown role ${JSON.stringify(filter.role)}. Pass one of ${LCM_ROLES.join(", ")}.`;
  }
  for (const key of ["dateStart", "dateEnd"] as const) {
    const value = filter[key];
    if (value !== undefined && (!Number.isFinite(value) || value < 0)) {
      return `${key} must be a non-negative timestamp number.`;
    }
  }
  if (filter.toolName !== undefined && filter.toolName.trim().length === 0) {
    return "toolName must be a non-empty tool name.";
  }
  return undefined;
}

/** The `[tool:Name]` marker in front of a tool call's arguments, so a scoped
 * search needs no table or index. */
export function toolMarker(toolName: string): string {
  return `[tool:${toolName}]`;
}

/** Quote a string as one FTS5 phrase. Embedded quotes double; JSON.stringify
 * emits backslash escapes which FTS5 rejects. */
export function ftsPhrase(text: string): string {
  return `"${text.replace(/"/g, '""')}"`;
}

/** Rewrite an FTS5 query to its tool-scoped form. The marker passes as a quoted
 * phrase, which the FTS5 tokenizer splits the same way as the stored text, so
 * prose with the same adjacent words (for example "which tool read the file")
 * can also match. Anchoring to the row start would miss mixed blocks because
 * entryToText appends blocks in order, so the scoped search keeps this broader
 * match and callers read the hit to confirm the tool. */
export function withToolScope(query: string, toolName: string): string {
  return `(${query}) AND ${ftsPhrase(toolMarker(toolName))}`;
}

/** Row ids a tool scope covers: the call rows that name the tool plus the
 * toolResult rows that follow them. Pi stores a call and its result in
 * separate rows, so a same-row `query AND marker` FTS misses a word found
 * only in the result. A trailing run of toolResult rows after a marker row
 * belongs to that call batch; any other role ends the run, as does a
 * toolResult row that names a different tool. Bracket text is checked
 * directly so one row naming two tools anchors both, and
 * mechanicalToolNameOf covers the `tool <name>` and payload forms. User and
 * custom rows never open a scope, so quoting a marker in chat pulls in no
 * results; a mixed assistant block still opens through its literal marker. */
export function toolScopeMessageIds(
  store: LcmStore,
  toolName: string,
  opts?: { includeRemoved?: boolean; withinMessageIds?: ReadonlySet<number> },
): Set<number> {
  const want = toolName.trim().toLowerCase();
  const out = new Set<number>();
  // A name with a bracket would match the text behind the name, a secret too.
  if (want.length === 0 || want.includes("]")) return out;
  const scope = opts?.withinMessageIds;
  const includeRemoved = opts?.includeRemoved === true;
  const visible = store
    .allMessages()
    .filter(
      (m) =>
        (includeRemoved || m.removedAt === undefined) && (scope === undefined || scope.has(m.id)),
    );
  let open = false;
  for (const row of visible) {
    const namesTool =
      row.role !== "user" &&
      row.role !== "custom" &&
      (row.text.toLowerCase().includes(`[tool:${want}]`) ||
        mechanicalToolNameOf({ text: row.text, payload: row.payload, role: row.role }) === want);
    if (namesTool) {
      out.add(row.id);
      open = true;
      continue;
    }
    if (row.role === "toolResult" && open) {
      const other = mechanicalToolNameOf({ text: row.text, payload: row.payload }) ?? "";
      if ((other.length > 0 && other !== want) || /\[tool:/i.test(row.text)) {
        open = false;
        continue;
      }
      out.add(row.id);
      continue;
    }
    if (row.role !== "toolResult") open = false;
  }
  return out;
}

export function grepView(
  store: LcmStore,
  redact: (text: string) => string,
  params: {
    query?: string;
    pattern?: string;
    caseSensitive?: boolean;
    offset?: number;
    limit?: number;
    summaryId?: number;
    includeRemoved?: boolean;
    /** Resume a pattern scan after this entry id, which is what a deadline stop
     * names. A page cannot express where a clock ran out. */
    after?: string;
    now?: () => number;
    /** Where to look for a query: in the index, in the text, or in both. */
    look?: QueryParams["look"];
    textDeadlineAt?: number;
    /** Characters that are read to rank the matches. See `READ_CHARS`. */
    readChars?: number;
    /** Tool the continuation marker names. Defaults to `lcm_expand_query`. */
    expandTool?: string;
    role?: GrepFilter["role"];
    dateStart?: number;
    dateEnd?: number;
    /** Query searches only; with a pattern it is refused. */
    toolName?: string;
  },
): ViewResult {
  let withinMessageIds: Set<number> | undefined;
  if (params.summaryId !== undefined) {
    if (!store.getSummary(params.summaryId)) {
      return { ok: false, text: `No summary with id ${params.summaryId}.` };
    }
    withinMessageIds = new Set(store.coveredMessageIds(params.summaryId));
  }
  const filterProblem = grepFilterProblem({
    ...(params.role === undefined ? {} : { role: params.role }),
    ...(params.dateStart === undefined ? {} : { dateStart: params.dateStart }),
    ...(params.dateEnd === undefined ? {} : { dateEnd: params.dateEnd }),
    ...(params.toolName === undefined ? {} : { toolName: params.toolName }),
  });
  if (filterProblem !== undefined) return { ok: false, text: filterProblem };
  const grepOpts = {
    withinMessageIds,
    ...(params.role === undefined ? {} : { role: params.role }),
    ...(params.dateStart === undefined ? {} : { dateStart: params.dateStart }),
    ...(params.dateEnd === undefined ? {} : { dateEnd: params.dateEnd }),
  };
  const limit = params.limit ?? GREP_PAGE_HITS;
  const offset = Math.max(0, params.offset ?? 0);
  const includeRemoved = params.includeRemoved === true;
  const expandTool = params.expandTool ?? "lcm_expand_query";
  if (params.pattern !== undefined && params.query !== undefined) {
    return { ok: false, text: "Pass query or pattern, not both." };
  }
  if (params.pattern !== undefined) {
    if (params.toolName !== undefined) {
      return { ok: false, text: "toolName scopes a query search. Pass query rather than pattern." };
    }
    let afterRowId = 0;
    if (params.after !== undefined) {
      const row = store.messageByEntryId(params.after);
      if (!row) return { ok: false, text: `No stored message with entry id ${params.after}.` };
      afterRowId = row.id;
    }
    return patternView(store, redact, {
      pattern: params.pattern,
      caseSensitive: params.caseSensitive === true,
      offset,
      limit,
      includeRemoved,
      afterRowId,
      now: params.now ?? Date.now,
      expandTool,
      ...grepOpts,
    });
  }
  if (params.after !== undefined) {
    return { ok: false, text: "after resumes a pattern scan; pass pattern rather than query." };
  }
  if (params.query === undefined) {
    return { ok: false, text: "Pass a query (FTS5) or a pattern (regular expression)." };
  }
  return queryView(store, redact, {
    query: params.query,
    ...(params.toolName === undefined ? {} : { toolName: params.toolName }),
    filter: { ...grepOpts, includeRemoved },
    limit,
    offset,
    expandTool,
    now: params.now ?? Date.now,
    ...(params.look === undefined ? {} : { look: params.look }),
    ...(params.textDeadlineAt === undefined ? {} : { textDeadlineAt: params.textDeadlineAt }),
    ...(params.readChars === undefined ? {} : { readChars: params.readChars }),
  });
}

export interface QueryParams {
  query: string;
  /** Only the rows of this tool: its calls and the results after them. */
  toolName?: string;
  filter: RecallFilter;
  limit: number;
  offset: number;
  redact: (text: string) => string;
  now: () => number;
  /** Only one of the two places. Both by default. */
  look?: "index" | "text";
  /** When to stop reading the text. One second from now by default. */
  textDeadlineAt?: number;
  /** Characters that are read to rank the matches. See `READ_CHARS`. */
  readChars?: number;
}

export interface QueryResult {
  /** This page: what the index has, then what only the text has. */
  indexed: GrepHit[];
  inText: GrepHit[];
  /** Matches in the index, on all pages. Undefined when they were not all looked at. */
  total?: number;
  /** The matches that were read to rank all of them, when there are more. */
  read?: number;
  text?: TextSearch;
  /** The query as FTS5 took it. */
  pattern: string;
  filter: RecallFilter;
  /** The text was not read, since only the index knows NOT, NEAR and brackets. */
  onlyWords: boolean;
}

/** One list from two places: every match of the index in its order, then the
 * messages that only the text has, the newest first. An offset counts through both.
 * Reading the text takes longer, so that waits until the index cannot fill a page.
 * Undefined for a query that is refused, or that FTS5 rejects also as a phrase. */
export function runQuery(store: LcmStore, params: QueryParams): QueryResult | undefined {
  const { query, toolName, limit, offset, look, now, redact } = params;
  const filter: RecallFilter =
    toolName === undefined
      ? params.filter
      : {
          ...params.filter,
          withinMessageIds: toolScopeMessageIds(store, toolName, {
            includeRemoved: params.filter.includeRemoved === true,
            ...(params.filter.withinMessageIds === undefined
              ? {}
              : { withinMessageIds: params.filter.withinMessageIds }),
          }),
        };
  // FTS5 rejects some syntax (unbalanced quotes, stray operators) with an
  // error, so the same query is retried as a quoted phrase.
  const found = indexMatches(store, query, filter) ?? indexMatches(store, ftsPhrase(query), filter);
  if (found === undefined) return undefined;
  const { pattern, ids, candidates } = found;
  const lookAt = (row: ScannedRow): Sight => {
    const masked = redact(row.text);
    if (masked === row.text) return ids.has(row.rowid) ? { chars: masked.length } : undefined;
    const open = matchingOpenText(pattern, row.text, masked);
    return open === undefined ? undefined : { chars: masked.length, open };
  };
  const page =
    look === "text"
      ? { hits: [] }
      : visibleMatches(store, { ...params, pattern, candidates, lookAt });
  const { hits: indexed, total, read } = page;
  const result = { indexed, inText: [], total, read, pattern, filter, onlyWords: false };
  if (look === "index" || (look === undefined && indexed.length >= limit)) return result;
  const words = wordsOf(pattern);
  if (words === undefined) return { ...result, onlyWords: true };
  const text = searchText(store, words, {
    ...filter,
    limit: limit - indexed.length,
    offset: Math.max(0, offset - (total ?? 0)),
    // One that the index only has for a secret can still have the words elsewhere.
    isKnown: (row) => candidates.has(row.rowid) && lookAt(row) !== undefined,
    redact,
    now,
    deadlineAt: params.textDeadlineAt ?? now() + PATTERN_DEADLINE_MS,
  });
  return { ...result, inText: text.hits, text };
}

interface IndexMatches {
  /** The query as FTS5 took it. */
  pattern: string;
  ids: ReadonlySet<number>;
  /** The matches, and what only a NOT leaves out: that can be because of a secret. */
  candidates: ReadonlySet<number>;
}

function indexMatches(
  store: LcmStore,
  pattern: string,
  filter: RecallFilter,
): IndexMatches | undefined {
  const ids = store.grepIds(pattern, filter);
  if (ids === undefined) return undefined;
  const wider = withoutNot(pattern);
  const candidates = wider === pattern ? ids : store.grepIds(wider, filter);
  return candidates === undefined ? undefined : { pattern, ids, candidates };
}

/** A page of what the index has, the best first, without the matches that are only in
 * a secret. When there are too many to read all of them, a match with a secret that
 * was not read comes last, since its rank tells about the secret, and there is no
 * total. */
function visibleMatches(
  store: LcmStore,
  opts: Pick<QueryParams, "limit" | "offset" | "readChars"> & {
    pattern: string;
    candidates: ReadonlySet<number>;
    lookAt: (row: ScannedRow) => Sight;
  },
): { hits: GrepHit[]; total?: number; read?: number } {
  const { limit, offset, lookAt } = opts;
  const { best, ranked, read, isAll } = rankMatches(
    store,
    opts.pattern,
    opts.candidates,
    lookAt,
    opts.readChars,
  );
  if (isAll) {
    const rows = store.rowsById(best.slice(offset, offset + limit));
    return { hits: [...rows].map((row) => hitOf(store, row)), total: best.length };
  }
  const hits: GrepHit[] = [];
  const last: ScannedRow[] = [];
  let seen = 0;
  for (const row of store.rowsById(best)) {
    if (!ranked.has(row.rowid)) {
      const sight = lookAt(row);
      if (sight?.open !== undefined) last.push(row);
      if (sight === undefined || sight.open !== undefined) continue;
    }
    seen++;
    if (seen <= offset) continue;
    if (hits.length === limit) return { hits, read };
    hits.push(hitOf(store, row));
  }
  for (const row of last.sort((a, b) => b.rowid - a.rowid)) {
    seen++;
    if (seen > offset && hits.length < limit) hits.push(hitOf(store, row));
  }
  return { hits, total: seen, read };
}

const OWN_CALL = /^\s*(?:\[tool:|tool\s+)lcm_/im;

/** Whether a hit is only an earlier search or reading in the history. Its call and
 * its result repeat the words, which says nothing about where else they are. In
 * OpenCode one row holds both. In Pi a result does not name its tool, so with
 * several calls at once all of their results count as ours. */
export function isEarlierSearch(
  store: LcmStore,
  hit: GrepHit,
  redact: (text: string) => string,
): boolean {
  // How far a search goes depends on this, so it must not tell what a secret holds.
  const text = redact(hit.text);
  if (hit.role === "assistant") return OWN_CALL.test(text);
  if (hit.role !== "toolResult") return false;
  const [head = ""] = text.trimStart().split("\n", 1);
  if (/^tool\s+[\w:/.-]+ /i.test(head)) return OWN_CALL.test(head);
  return OWN_CALL.test(redact(store.callerOf(hit.entryId)?.text ?? ""));
}

function queryView(
  store: LcmStore,
  redact: (text: string) => string,
  params: Omit<QueryParams, "redact"> & { expandTool: string },
): ViewResult {
  const { offset, expandTool } = params;
  const query = JSON.stringify(params.query);
  const result = runQuery(store, { ...params, redact });
  if (result === undefined) {
    return { ok: false, text: `Invalid search query ${query}; try simpler keywords.` };
  }
  const { indexed, inText, total, text } = result;
  const hits = indexed.length + inText.length;
  const removed = total === 0 ? removedMatches(store, redact, params, inText.length === 0) : 0;
  const undone = `Match(es) for ${query} exist on a branch that left the active path; pass include_removed to read them.`;
  if (hits === 0) {
    const cut = text?.late === true;
    const more = total !== 0 && offset > 0 ? "more " : "";
    const miss = cut
      ? `No ${more}matches for ${query} in the index, and the time ended after the newest ${text.rows} message(s) of the text, so this is not a complete answer${goOn(store, text, result.filter)}.`
      : `No ${more}matches for ${query} in session history.`;
    const wordsOnly = " NOT, NEAR and brackets find only whole words.";
    return {
      ok: true,
      text: removed > 0 ? undone : result.onlyWords && total === 0 ? `${miss}${wordsOnly}` : miss,
      details: {
        hits: 0,
        ...(removed > 0 ? { removed } : {}),
        ...(cut ? { late: true } : {}),
        ...(params.look === "text" && text !== undefined ? { textRows: text.rows } : {}),
      },
    };
  }
  // Both parts share the room of one answer.
  const shown = fitting(
    [...indexed, ...inText].map((hit) => () => queryLine(hit, redact, expandTool)),
  );
  const fromIndex = shown.slice(0, indexed.length);
  const fromText = shown.slice(indexed.length);
  const isCut = shown.length < hits;
  const seen = offset + shown.length;
  const lines: string[] = [];
  if (fromIndex.length > 0) {
    lines.push(
      offset === 0 && fromIndex.length === total
        ? `Found ${total} match(es):`
        : `Match(es) ${offset + 1}..${offset + fromIndex.length} of ${total ?? `more than ${offset + indexed.length}`}:`,
      ...fromIndex,
    );
  }
  if (fromText.length > 0) {
    lines.push(
      total === 0
        ? `The index has no match. Found ${fromText.length} in the text itself, also inside longer words:`
        : `Found ${fromText.length} more in the text itself, also inside longer words:`,
      ...fromText,
    );
  }
  if (total !== undefined && seen < total) {
    lines.push(`… ${total - seen} more; pass offset ${seen} for the next page.`);
  } else if (total === undefined || isCut || text?.more) {
    lines.push(`… more matches exist; pass offset ${seen} for the next page.`);
  } else if (text === undefined && !result.onlyWords && params.look === undefined) {
    lines.push(
      `… the index has no more; pass offset ${seen} to look in the text itself, also inside longer words.`,
    );
  }
  if (result.read !== undefined && fromIndex.length > 0) {
    lines.push(
      `… ranked by the newest ${result.read} matches; older ones with a masked secret can come last.`,
    );
  }
  if (text?.late && !isCut) {
    lines.push(
      `… the time ended after the newest ${text.rows} message(s) of the text, so older ones can hold more${goOn(store, text, result.filter)}.`,
    );
  }
  if (removed > 0) lines.push(undone);
  return {
    ok: true,
    text: lines.join("\n"),
    details: {
      hits: shown.length,
      offset,
      ...(total === undefined ? {} : { total }),
      ...(params.look === "index"
        ? { earlierSearches: indexed.filter((hit) => isEarlierSearch(store, hit, redact)).length }
        : {}),
      ...(fromText.length > 0 ? { inText: fromText.length } : {}),
      ...(text?.late ? { late: true } : {}),
      ...(params.look === "text" && (text?.more || isCut) ? { hasMore: true } : {}),
      ...(params.look === "text" && text !== undefined ? { textRows: text.rows } : {}),
    },
  };
}

/** How to reach the messages that a search had no time for. */
function goOn(store: LcmStore, { lastRowId }: TextSearch, filter: RecallFilter): string {
  const date = lastRowId === undefined ? undefined : store.dateOfUnread(lastRowId, filter);
  return date === undefined ? "" : `; pass date_end ${date} to go on with those`;
}

/** Whether only messages match that left the active path, which is worth telling
 * apart from no match at all. No count is claimed, so one page is enough. The text
 * is read only when nothing else was found. */
function removedMatches(
  store: LcmStore,
  redact: (text: string) => string,
  params: Omit<QueryParams, "redact">,
  alsoText: boolean,
): number {
  if (params.filter.includeRemoved === true || store.removedMessageCount() === 0) return 0;
  const filter = { ...params.filter, includeRemoved: true };
  const found = runQuery(store, {
    ...params,
    redact,
    filter,
    ...(alsoText ? {} : { look: "index" as const }),
  });
  return (found?.indexed.length ?? 0) + (found?.inText.length ?? 0);
}

/** The lines that one answer has room for, and at least one. A caller goes on behind
 * the last of them, so it must not count what was left out. */
function fitting(lineOf: ReadonlyArray<() => string>): string[] {
  const lines: string[] = [];
  let budget = RESULT_BUDGET_CHARS;
  for (const line of lineOf) {
    if (budget <= 0) break;
    const next = line();
    budget -= next.length;
    lines.push(next);
  }
  return lines;
}

function queryLine(h: GrepHit, redact: (text: string) => string, expandTool: string): string {
  const pointer = h.coveringSummaryId === undefined ? "" : ` #${h.coveringSummaryId}`;
  const removed = h.removed === true ? " [removed]" : "";
  const flat = redact(h.text.replace(/\s+/g, " "));
  const dropped = flat.length - MAX_LINE_CHARS;
  const shown =
    dropped > 0
      ? `${flat.slice(0, MAX_LINE_CHARS)} [lcm:more ${dropped} chars; read them with ${expandTool}({entry_id:"${h.entryId}"})]`
      : flat;
  return `[${h.entryId}] (${h.role})${pointer}${removed} ${shown}`;
}

function patternView(
  store: LcmStore,
  redact: (text: string) => string,
  params: {
    pattern: string;
    caseSensitive: boolean;
    offset: number;
    limit: number;
    withinMessageIds?: ReadonlySet<number>;
    includeRemoved: boolean;
    afterRowId: number;
    now: () => number;
    expandTool: string;
    role?: GrepFilter["role"];
    dateStart?: number;
    dateEnd?: number;
  },
): ViewResult {
  const deadlineAt = params.now() + PATTERN_DEADLINE_MS;
  const compiled = compilePattern(params.pattern, params.caseSensitive);
  if (!compiled.ok) return { ok: false, text: compiled.reason };
  const expandTool = params.expandTool;
  let outcome: PatternScanOutcome;
  try {
    outcome = scanPaged(store, redact, compiled.pattern, params, deadlineAt);
  } catch (error) {
    return { ok: false, text: `Nothing was searched: ${errorText(error)}.` };
  }
  const lineOf = (hit: PatternHit): string => {
    const pointer = `${hit.row.entryId} (${hit.row.role})${hit.row.removed ? " [removed]" : ""}`;
    const flat = redact(hit.row.text.replace(/\s+/g, " "));
    const more = hit.matches > 1 ? ` (+${hit.matches - 1} more in this row)` : "";
    const cut = hit.partial
      ? ` [lcm:scan-partial ${hit.scannedChars} of ${hit.row.text.length} chars]`
      : "";
    const dropped = flat.length - MAX_LINE_CHARS;
    const shown =
      dropped > 0
        ? `${flat.slice(0, MAX_LINE_CHARS)} [lcm:more ${dropped} chars; read them with ${expandTool}({entry_id:"${hit.row.entryId}"})]`
        : flat;
    return `[${pointer}]${cut} ${shown}${more}`;
  };
  const shown = fitting(outcome.hits.map((hit) => () => lineOf(hit)));
  // What found no room comes before anything behind the place the scan stopped at.
  const isCut = shown.length < outcome.hits.length;
  const lines: string[] = [];
  if (outcome.hits.length === 0) {
    // A miss is a documented outcome, not silence: what was scanned is the
    // difference between "no match" and "stopped before the match".
    lines.push(
      `No matches for pattern ${JSON.stringify(params.pattern)} in ${outcome.rows} stored message(s) scanned${scanNote(outcome)}.`,
    );
  } else {
    lines.push(
      `Pattern match(es) ${params.offset + 1}..${params.offset + shown.length}${isCut || outcome.more ? " or more" : ""} in ${outcome.rows} stored message(s) scanned:`,
      ...shown,
    );
  }
  if (isCut || outcome.more) {
    lines.push(
      `… more matches exist; pass offset ${params.offset + shown.length} for the next page.`,
    );
  }
  const after = outcome.cutEntryId ?? outcome.lastEntryId;
  // What was passed over already must not be passed over again behind it.
  const offsetLeft = Math.max(0, params.offset - outcome.skipped);
  const resume = `pass after "${after}"${params.offset > 0 ? ` and offset ${offsetLeft}` : ""}`;
  if (outcome.stopped === "deadline" && !isCut) {
    lines.push(
      outcome.cutEntryId !== undefined
        ? `… message "${outcome.cutEntryId}" was not searched to its end within ${PATTERN_DEADLINE_MS}ms; ${resume} to go on behind it, or narrow the pattern.`
        : after !== undefined
          ? `… scanning stopped at ${PATTERN_DEADLINE_MS}ms after ${outcome.rows} message(s); ${resume} to continue from there, or narrow the pattern.`
          : `… nothing was searched within ${PATTERN_DEADLINE_MS}ms; run the same search again.`,
    );
  }
  return {
    ok: true,
    text: lines.join("\n"),
    details: {
      hits: shown.length,
      offset: params.offset,
      ...(outcome.partialRows > 0 ? { partialRows: outcome.partialRows } : {}),
      // Only a deadline needs a resume point: a full page continues by offset,
      // and a finished scan has nowhere to resume.
      ...(outcome.stopped === "deadline" && !isCut && after !== undefined ? { after } : {}),
      stopped: isCut ? "page" : outcome.stopped,
    },
  };
}

function scanNote(outcome: PatternScanOutcome): string {
  const parts: string[] = [];
  if (outcome.stopped === "deadline") parts.push(`stopped at ${PATTERN_DEADLINE_MS}ms`);
  if (outcome.partialRows > 0) {
    parts.push(
      `${outcome.partialRows} row(s) longer than ${PATTERN_ROW_CHARS} chars, scanned to the cap`,
    );
  }
  return parts.length === 0 ? "" : ` (${parts.join("; ")})`;
}

/** The pattern sees only what the answers show. To check its matches afterwards would not
 * be enough: `^(?!.*sk-abc)` tells about a secret by a message that is missing. */
function* maskedRows(rows: readonly ScannedRow[], redact: (text: string) => string) {
  for (const row of rows) yield { ...row, text: redact(row.text) };
}

function scanPaged(
  store: LcmStore,
  redact: (text: string) => string,
  pattern: CompiledPattern,
  params: {
    offset: number;
    limit: number;
    withinMessageIds?: ReadonlySet<number>;
    includeRemoved: boolean;
    afterRowId: number;
    now: () => number;
    role?: GrepFilter["role"];
    dateStart?: number;
    dateEnd?: number;
  },
  deadlineAt: number,
): PatternScanOutcome {
  let cursor = params.afterRowId;
  const collected: PatternScanOutcome = {
    hits: [],
    rows: 0,
    skipped: 0,
    partialRows: 0,
    more: false,
    stopped: "end",
  };
  let skipped = 0;
  const pageOpts = {
    withinMessageIds: params.withinMessageIds,
    includeRemoved: params.includeRemoved,
    ...(params.role === undefined ? {} : { role: params.role }),
    ...(params.dateStart === undefined ? {} : { dateStart: params.dateStart }),
    ...(params.dateEnd === undefined ? {} : { dateEnd: params.dateEnd }),
  };
  const isLarge = needsOwnProcess(pattern);
  for (let round = 0; ; round++) {
    const page = store.messagePage(cursor, PATTERN_PAGE_ROWS, pageOpts);
    if (page.length === 0) break;
    cursor = page[page.length - 1]!.rowid;
    if (isLarge && round > 0) {
      let chars = 0;
      for (let more = page; more.length > 0 && params.now() < deadlineAt;) {
        for (const row of more) chars += row.text.length;
        if (chars >= PATTERN_PROCESS_CHARS) break;
        more = store.messagePage(cursor, PATTERN_PAGE_ROWS, pageOpts);
        for (const row of more) page.push(row);
        cursor = more.at(-1)?.rowid ?? cursor;
      }
    }
    const part = scanRows(maskedRows(page, redact), {
      pattern,
      offset: Math.max(0, params.offset - skipped),
      limit: params.limit - collected.hits.length,
      perRowChars: PATTERN_ROW_CHARS,
      deadlineAt,
      now: params.now,
    });
    collected.rows += part.rows;
    collected.partialRows += part.partialRows;
    collected.hits.push(...part.hits);
    skipped += part.skipped;
    collected.lastRowId = part.lastRowId ?? collected.lastRowId;
    collected.lastEntryId = part.lastEntryId ?? collected.lastEntryId;
    if (part.stopped === "deadline") {
      collected.stopped = "deadline";
      // A row that takes a whole call takes the next one too, so go on behind it.
      if (collected.rows === 0) collected.cutEntryId = part.cutEntryId;
      break;
    }
    if (part.more) {
      collected.more = true;
      collected.stopped = "page";
      break;
    }
  }
  collected.skipped = skipped;
  return collected;
}

export function describeView(
  store: LcmStore,
  redact: (text: string) => string,
  id: number,
): ViewResult {
  const node = store.getSummary(id);
  if (!node) return { ok: false, text: `No summary with id ${id}.` };
  const children = childNodes(store, node.id);
  const parents = store.parentSummaryIds(node.id);
  const files = store.filesForSummaries([node.id]);
  const ids = (xs: number[]) => xs.map((x) => `#${x}`).join(", ");
  const costs = nodeCosts(store, node, children);
  const lines = [
    `Summary #${node.id} (${node.kind}, depth ${node.depth}, ${node.tokens} tokens)`,
    `Quality: ${node.quality}`,
    `Span: ${node.firstEntryId} .. ${node.lastEntryId}`,
    `Costs: source ${costs.source} tokens across ${costs.messages} messages; subtree ${costs.subtree} tokens`,
    ...((node.thoroughText ?? "") === ""
      ? []
      : [`Tiers: thorough ${node.thoroughTokens} tokens (shown), terse ${node.tokens} tokens`]),
    ...(files.length > 0
      ? [`Files: ${files.map((f) => fileLine(store, f, redact)).join("; ")}`]
      : []),
    ...(children.length > 0 ? [`Children: ${ids(children.map((c) => c.id))}`] : []),
    ...(parents.length > 0 ? [`Parents: ${ids(parents)}`] : []),
    ...(children.length > 0
      ? ["Child costs:", ...children.map((c) => `  ${costLine(store, c)}`)]
      : []),
    "",
    redact(node.thoroughText ?? node.text),
  ];
  return {
    ok: true,
    text: lines.join("\n"),
    details: {
      id: node.id,
      kind: node.kind,
      depth: node.depth,
      tokens: node.tokens,
      quality: node.quality,
    },
  };
}

/** A message read: the entry must be covered when the caller named a summary,
 * which catches a mismatched id instead of silently reading a different entry. */
function readMessage(
  store: LcmStore,
  redact: (text: string) => string,
  params: { id?: number; entryId: string; charOffset: number; maxChars: number },
): ViewResult {
  if (params.id !== undefined) {
    if (!store.getSummary(params.id)) {
      return { ok: false, text: `No summary with id ${params.id}.` };
    }
    const covered = store.messageByEntryId(params.entryId);
    if (!covered || !store.coveredMessageIds(params.id).includes(covered.id)) {
      return {
        ok: false,
        text: `Message ${params.entryId} is not covered by summary #${params.id}.`,
      };
    }
    return readWindow(covered, redact, params);
  }
  const message = store.messageByEntryId(params.entryId);
  if (!message) return { ok: false, text: `No stored message with entry id ${params.entryId}.` };
  return readWindow(message, redact, params);
}

/** One message as a window of its readable body. A message that left the active
 * branch is read anyway, with a marker: the caller asked for that id, and
 * retention is the product. */
function readWindow(
  message: StoredMessage,
  redact: (text: string) => string,
  params: { charOffset: number; maxChars: number },
): ViewResult {
  const body = redact(readableBody(message));
  const offset = Math.max(0, Math.min(params.charOffset, body.length));
  const window = body.slice(offset, offset + Math.max(1, params.maxChars));
  const end = offset + window.length;
  const more = end < body.length;
  const raw = message.payload === undefined ? "" : " raw blocks";
  const header = `${messageHeader(message.entryId, message.role)}${raw} chars ${offset}..${end} of ${body.length}${more ? `, continue with entry_id "${message.entryId}" and char_offset ${end}` : ""}`;
  const removed =
    message.removedAt === undefined
      ? ""
      : `[lcm:removed ${message.entryId} is not on the active branch; text retained]\n`;
  return {
    ok: true,
    text: `${removed}${header}\n\n${window}`,
    details: {
      total: body.length,
      offset,
      entryId: message.entryId,
      ...(message.removedAt === undefined ? {} : { removed: true }),
    },
  };
}

/** List a summary's messages, or read one as a window. Without a summary an
 * entry id reads directly; with `anchor` and offset 0 the window centers on
 * that entry, clamped at the span edges. A nonzero offset with `anchor` is an
 * absolute message index, so the next page starts from the reported offset. */
export type ExpandParams =
  | {
      mode: "list";
      id: number;
      offset: number;
      limit: number;
      maxChars: number;
      /** Characters of all listed messages together. The first one is always
       * listed. */
      totalChars?: number;
      anchor?: string;
    }
  | { mode: "message"; id?: number; entryId: string; charOffset: number; maxChars: number };

export function expandView(
  store: LcmStore,
  redact: (text: string) => string,
  params: ExpandParams,
): ViewResult {
  if (params.mode === "message") return readMessage(store, redact, params);
  const node = store.getSummary(params.id);
  if (!node) return { ok: false, text: `No summary with id ${params.id}.` };
  const messages = store.messagesByIds(store.coveredMessageIds(params.id));
  const limit = Math.max(0, params.limit);
  let offset = Math.max(0, params.offset);
  let anchorIndex: number | undefined;
  if (params.anchor !== undefined) {
    // Resolve the anchor through the span, not the covered list, so a typo
    // and an entry outside the summary read differently.
    const bounds = store.spanBounds([node.firstEntryId, node.lastEntryId]);
    const spanMessages =
      bounds === null ? [] : store.messagesInSpan(bounds.firstEntryId, bounds.lastEntryId);
    const at = spanMessages.findIndex((m) => m.entryId === params.anchor);
    if (at === -1) return { ok: false, text: `No stored message with entry id ${params.anchor}.` };
    const coveredAt = messages.findIndex((m) => m.entryId === params.anchor);
    if (coveredAt === -1) {
      return {
        ok: false,
        text: `Message ${params.anchor} is not covered by summary #${params.id}.`,
      };
    }
    anchorIndex = coveredAt;
    // With offset 0 the window centers on the anchor; a nonzero offset is an
    // absolute message index so a caller paging from the reported offset moves
    // forward without overlap.
    if (Math.max(0, params.offset) === 0) {
      offset = Math.max(
        0,
        Math.min(coveredAt - Math.floor(limit / 2), Math.max(0, messages.length - limit)),
      );
    } else {
      offset = Math.max(0, params.offset);
    }
  }
  const end = Math.min(messages.length, offset + limit);
  const partAt = (index: number): string => {
    const m = messages[index]!;
    return `${messageHeader(m.entryId, m.role)}\n${clippedMessage(m.entryId, redact(readableBody(m)), params.maxChars)}`;
  };
  const parts: string[] = [];
  let room = params.totalChars ?? Number.POSITIVE_INFINITY;
  const take = (index: number, side: "push" | "unshift"): boolean => {
    const part = partAt(index);
    if (parts.length > 0 && part.length > room) return false;
    parts[side](part);
    room -= part.length;
    return true;
  };
  // Outwards from the anchor, so that it is in the listing when not all fits. A
  // caller that names an offset goes through the messages, so that page begins there.
  const middle = anchorIndex !== undefined && params.offset <= 0 ? anchorIndex : offset;
  let next = middle;
  let before = middle - 1;
  let [down, up] = [true, true];
  while (down || up) {
    down &&= next < end && take(next, "push");
    if (down) next++;
    up &&= before >= offset && take(before, "unshift");
    if (up) before--;
  }
  offset = before + 1;
  const hasMore = next < messages.length;
  const inside = anchorIndex !== undefined && anchorIndex >= offset && anchorIndex < next;
  const listed = `Summary #${params.id} → ${messages.length} original messages (showing ${parts.length} from ${offset})${inside ? ` anchored at ${params.anchor}` : ""}${hasMore ? ", use offset to page" : ""}${inside && offset > 0 ? `; offset counts from the first message, so a smaller one goes back, and without anchor 0 is the start` : ""}`;
  return {
    ok: true,
    text: `${listed}\n\n${parts.join("\n\n")}`,
    details: {
      total: messages.length,
      offset,
      ...(anchorIndex === undefined ? {} : { anchor: params.anchor, anchorIndex }),
    },
  };
}

/** Tie-break for display order only, not a ranking model. */
const OVERLAP_STOP_WORDS = new Set(
  "a,an,and,are,as,at,be,but,by,for,from,had,has,have,how,i,in,is,it,its,of,on,or,that,the,their,then,there,these,they,this,to,was,were,what,when,where,which,who,with,you,your".split(
    ",",
  ),
);

function queryWords(query: string): Set<string> {
  const words = query
    .toLowerCase()
    .split(/[^a-z0-9]+/)
    .filter((w) => w.length > 2 && !OVERLAP_STOP_WORDS.has(w));
  return new Set(words);
}

/** Sort headers the caller already holds, so FTS plus regex stay the recall
 * path and no score is stored. Ties keep input order. */
export function orderSummariesByOverlap<T extends { text: string }>(
  query: string,
  nodes: readonly T[],
): T[] {
  const words = queryWords(query);
  if (words.size === 0) return [...nodes];
  return nodes
    .map((node, index) => {
      const haystack = new Set(node.text.toLowerCase().split(/[^a-z0-9]+/));
      let score = 0;
      for (const w of words) if (haystack.has(w)) score++;
      return { node, index, score };
    })
    .sort((a, b) => b.score - a.score || a.index - b.index)
    .map((r) => r.node);
}

/** At or above this length with no linked file a body reads as `large-inline`,
 * matching the ingest default, so view and writer agree. */
export const LARGE_INLINE_CHARS = 32_000;

/** A read-only files manifest, built at read time, so nothing is stored and
 * no model is called. */
export function filesView(
  store: LcmStore,
  redact: (text: string) => string,
  opts?: { summaryId?: number },
): ViewResult {
  let firstEntryId: string;
  let lastEntryId: string;
  let messageIds: number[];
  if (opts?.summaryId !== undefined) {
    const node = store.getSummary(opts.summaryId);
    if (!node) return { ok: false, text: `No summary with id ${opts.summaryId}.` };
    firstEntryId = node.firstEntryId;
    lastEntryId = node.lastEntryId;
    messageIds = store.coveredMessageIds(node.id);
  } else {
    const span = store.entrySpan();
    if (!span) return { ok: true, text: "No history is stored yet.", details: { files: 0 } };
    firstEntryId = span.first;
    lastEntryId = span.last;
    messageIds = store.allMessages().map((m) => m.id);
  }
  const linked = store.filesForMessages(messageIds);
  const seen = new Map<string, (typeof linked)[number]>();
  for (const f of linked) if (!seen.has(f.fileId)) seen.set(f.fileId, f);
  const files = [...seen.values()].sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
  const withFiles = new Set(linked.map((f) => f.messageId));
  const uncovered = store.uncoveredMessagesInSpan(firstEntryId, lastEntryId);
  const bodies = store.messagesInSpan(firstEntryId, lastEntryId);
  const largeInline = bodies.filter(
    (m) => m.text.length >= LARGE_INLINE_CHARS && !withFiles.has(m.id),
  );
  const lines = [
    `Files linked in ${firstEntryId} .. ${lastEntryId}: ${files.length} file(s), ${uncovered.length} uncovered message(s).`,
  ];
  for (const f of files) {
    const { path, preview } = maskedFile(f, store.fileBody(f.fileId), redact);
    const structure = preview.split("\n")[0] ?? "";
    lines.push(`${path} (${f.fileId}, ${f.bytes} chars, ${f.kind}; ${structure})`);
  }
  if (uncovered.length > 0) {
    lines.push(
      `[lcm:incomplete-coverage ${uncovered.length} message(s) in this span are covered by no summary]`,
    );
  }
  for (const m of largeInline) {
    lines.push(`[lcm:large-inline ${m.entryId} holds ${m.text.length} chars with no linked file]`);
  }
  if (files.length === 0 && uncovered.length === 0 && largeInline.length === 0) {
    lines.push("No files are linked in this span.");
  }
  return {
    ok: true,
    text: lines.join("\n"),
    details: {
      files: files.length,
      uncovered: uncovered.length,
      largeInline: largeInline.map((m) => m.entryId),
      ...(uncovered.length > 0 ? { incompleteCoverage: true } : {}),
    },
  };
}

export function historyManifest(store: LcmStore, limit: number, query?: string): string {
  const span = store.entrySpan();
  if (!span) return "No history is stored yet.";
  const frontier = store.frontier(span.first, span.last);
  if (frontier.length === 0) {
    return `${store.messageCount()} messages, ${span.first} .. ${span.last}; no summaries yet, so lcm_grep searches the raw messages.`;
  }
  const queryOrdered = query !== undefined && query.trim().length > 0;
  // Frontier reads oldest first; score a newest-first copy so ties and
  // wordless queries keep the newest summaries in a limited manifest.
  const ordered = queryOrdered
    ? orderSummariesByOverlap(query ?? "", [...frontier].reverse()).slice(0, limit)
    : frontier.slice(-limit).reverse();
  const omitted = frontier.length - ordered.length;
  const omittedNote =
    omitted <= 0
      ? ""
      : queryOrdered
        ? ` (${omitted} lower-overlap not listed)`
        : ` (${omitted} older not listed)`;
  return [
    `${frontier.length} top-level summaries cover messages ${span.first} .. ${span.last}${omittedNote}:`,
    ...ordered.map((n) => costLine(store, n)),
  ].join("\n");
}

function messageHeader(entryId: string, role: string): string {
  return `[${entryId}] (${role})`;
}

/** One file a node covers: its path, the opaque id, what the body is, and the
 * exploration summary the descriptor leads with, so a reader can choose a file
 * to open without reading any of them. */
function fileLine(store: LcmStore, f: FileDescriptor, redact: (text: string) => string): string {
  const { path, preview } = maskedFile(f, store.fileBody(f.fileId), redact);
  const structure = preview.split("\n")[0] ?? "";
  const named =
    structure.length <= STRUCTURE_IN_DESCRIBE_CHARS
      ? structure
      : `${structure.slice(0, STRUCTURE_IN_DESCRIBE_CHARS)}…`;
  return `${path} (${f.fileId}, ${f.bytes} chars, ${f.kind}; ${named})`;
}

const STRUCTURE_IN_DESCRIBE_CHARS = 120;

function readableBody(m: StoredMessage): string {
  return m.payload ?? m.text;
}

function clippedMessage(entryId: string, text: string, maxChars: number): string {
  const bound = Math.max(1, maxChars);
  if (text.length <= bound) return text;
  const shown = text.slice(0, bound);
  return `${shown}\n[lcm:more ${text.length - shown.length} chars; read them with entry_id "${entryId}" and char_offset ${shown.length}]`;
}

function childNodes(store: LcmStore, id: number): SummaryNode[] {
  return store.childSummaryIds(id).flatMap((childId) => {
    const child = store.getSummary(childId);
    return child ? [child] : [];
  });
}

interface NodeCosts {
  source: number;
  messages: number;
  subtree: number;
}

/**
 * Source tokens are what a full expansion would cost; subtree tokens are one
 * level down. A bounded reader needs both before it commits to an expansion.
 */
function nodeCosts(store: LcmStore, node: SummaryNode, children: SummaryNode[]): NodeCosts {
  const size = store.coveredSize(node.id);
  return {
    source: size.tokens,
    messages: size.messages,
    subtree: node.tokens + children.reduce((n, c) => n + c.tokens, 0),
  };
}

function costLine(store: LcmStore, node: SummaryNode): string {
  const costs = nodeCosts(store, node, childNodes(store, node.id));
  return `#${node.id} ${node.kind} depth ${node.depth}, ${node.tokens} tokens, source ${costs.source}, ${node.firstEntryId} .. ${node.lastEntryId}`;
}
