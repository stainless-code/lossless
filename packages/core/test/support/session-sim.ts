import assert from "node:assert/strict";

import {
  buildSynthetic,
  contextChars,
  cutIndexFor,
  projectionChars,
  type AlignedEntry,
  type AssemblyMsg,
} from "../../src/assembly.ts";
import {
  cutMayReplace,
  effectiveThresholds,
  nextAction,
  type CommitState,
} from "../../src/commit-policy.ts";
import { runCompaction } from "../../src/compaction-engine.ts";
import {
  applyContextPolicy,
  shouldKickBoundary,
  type ContextPolicyResult,
  type FailedBoundary,
} from "../../src/context-policy.ts";
import { tokensFromChars } from "../../src/estimate-tokens.ts";
import { entryToText, ingestEntries, isIngestible } from "../../src/ingest.ts";
import { LcmStore, normalizeRole } from "../../src/store.ts";
import type { LlmComplete } from "../../src/summarize.ts";

export interface SimOptions {
  /** Divides every budget, so a long session can be played with little text. */
  scale?: number;
  /** Requests a started pass needs before its summaries can be read. */
  passTakes?: () => number;
  passFails?: () => boolean;
  window?: number;
}

export interface SentRequest {
  outcome: ContextPolicyResult["outcome"];
  occupancy: number;
  /** Everything before the raw tail, or "" for raw history. */
  front: string;
}

/** A session driven the way the adapters drive one: the policy decides before
 * every request, a kick starts one pass at a time, and the answer is appended
 * after it. The store, the engine and the policy are the real ones. */
export class SimSession {
  readonly store = new LcmStore(":memory:");
  readonly requests: SentRequest[] = [];
  calls = 0;
  passes = 0;
  window: number;
  private raw: AssemblyMsg[] = [];
  private entries: AlignedEntry[] = [];
  private ids = 0;
  private pin: CommitState | null = null;
  private pinnedWindow = 0;
  private latches = new Map<string, FailedBoundary>();
  private pass: { aged: readonly AlignedEntry[]; due: number; fails: boolean } | null = null;
  private readonly opts: SimOptions;
  private readonly keepRecent: number;
  private readonly summaryTokens: number;
  private readonly leafChunkTokens: number;

  constructor(opts: SimOptions = {}) {
    const scale = opts.scale ?? 1;
    this.opts = opts;
    this.window = opts.window ?? 128_000 / scale;
    this.keepRecent = 20_000 / scale;
    this.summaryTokens = 1500 / scale;
    this.leafChunkTokens = 3000 / scale;
  }

  add(role: string, content: unknown): void {
    this.raw.push({ role, content });
    const text = entryToText(content);
    this.entries.push({ entryId: `e${this.ids++}`, role, text });
  }

  /** A new process: the store and the session survive, everything held in memory is gone. */
  restart(): void {
    this.pin = null;
    this.pass = null;
    this.latches.clear();
  }

  /** Pi's own compaction with the engine's summary: its entry is stored after the
   * messages it keeps and stands before them in the context. */
  async compact(cut = cutIndexFor(this.raw, this.keepRecent)): Promise<void> {
    if (!cut) return;
    this.ingest();
    await this.runPass(this.entries.slice(0, cut), false);
    this.raw = this.raw.slice(cut);
    this.entries = this.entries.slice(cut);
    this.add("compactionSummary", "everything before");
    this.ingest();
    this.raw.unshift(this.raw.pop()!);
    this.entries.unshift(this.entries.pop()!);
    this.pin = null;
  }

  /** The last place where a compaction would cut through a summary of this kind. */
  placeInside(kind: "leaf" | "condensed"): number | undefined {
    const top = this.entries.map(({ entryId }) => {
      const nodes = this.store.frontier(this.entries[0]!.entryId, this.entries.at(-1)!.entryId);
      const row = this.store.rowsOf([entryId]).get(entryId)!;
      return nodes.find((n) => n.kind === kind && this.store.coveredMessageIds(n.id).includes(row));
    });
    const at = top.findLastIndex(
      (node, i) => i > 0 && node?.id === top[i - 1]?.id && this.entries[i]!.role === "user" && node,
    );
    return at < 0 ? undefined : at;
  }

  /** The manual pass: it summarizes the whole session, the recent part too. */
  async passOverAll(): Promise<void> {
    if (this.entries.length > 0) await this.runPass(this.entries, false);
  }

  get swaps(): number {
    return this.requests.filter((r) => r.outcome === "swap").length;
  }

  private readonly llm: LlmComplete = Object.assign(
    async () => {
      this.calls++;
      return `summary ${this.calls}`;
    },
    { metrics: () => undefined },
  );

  private async settlePass(): Promise<void> {
    const pass = this.pass;
    if (!pass || this.requests.length < pass.due) return;
    this.pass = null;
    await this.runPass(pass.aged, pass.fails);
  }

  private async runPass(span: readonly AlignedEntry[], fails: boolean): Promise<void> {
    const { token } = this.store.openRun();
    await runCompaction(
      this.store.forRun(token),
      {
        span: span.map((e) => ({
          entryId: e.entryId,
          role: normalizeRole(e.role),
          text: e.text,
        })),
        targetTokens: this.summaryTokens,
      },
      this.llm,
      { leafChunkTokens: this.leafChunkTokens },
    );
    if (fails) this.store.abandonRun(token);
    else this.store.commitRun(token);
  }

  /** One request to the model: decide, check what is sent, then store what was new. */
  async request(): Promise<SentRequest> {
    await this.settlePass();
    const held = this.pinnedWindow === this.window ? this.pin : null;
    const chars = (held && projectionChars(held, this.raw)) ?? contextChars(this.raw);
    const tokens = tokensFromChars(chars);
    const result = applyContextPolicy(
      {
        rawMessages: this.raw,
        getCtxEntries: () => this.entries,
        occupancy: tokens / this.window,
        tokens,
        contextWindow: this.window,
        modelKey: "sim/model",
        thresholds: {},
        keepRecentTokens: this.keepRecent,
        summaryTokens: this.summaryTokens,
        clampNotified: true,
        commitState: this.pin,
        pinnedModelKey: "sim/model",
        pinnedWindow: this.pinnedWindow,
      },
      {
        thresholds: effectiveThresholds,
        nextAction,
        cutIndexFor,
        cutMayReplace,
        frontier: (first, last) => this.store.readyFrontier(first, last),
        rowsOf: (ids) => this.store.rowsOf(ids),
        holders: (nodes) => this.store.holders(nodes),
        buildSynthetic,
        redact: (text) => text,
      },
    );
    if (result.outcome === "swap") this.latches.clear();
    this.pin = result.commitState;
    this.pinnedWindow = result.pinnedWindow;
    if (result.outcome === "kick" && !this.pass) {
      const latch = this.latches.get(result.waitingFrom);
      if (shouldKickBoundary(latch, 0)) {
        this.latches.set(result.waitingFrom, {
          attempts: (latch?.attempts ?? 0) + 1,
          lastAt: 0,
        });
        this.passes++;
        this.pass = {
          aged: result.aged,
          due: this.requests.length + (this.opts.passTakes?.() ?? 1),
          fails: this.opts.passFails?.() ?? false,
        };
      }
    }
    const sent = ("messages" in result ? result.messages : undefined) ?? this.raw;
    this.check(sent, result.outcome);
    const request: SentRequest = {
      outcome: result.outcome,
      occupancy: tokensFromChars(contextChars(sent)) / this.window,
      front: sent === this.raw ? "" : String(sent[0]!.content),
    };
    this.requests.push(request);
    return request;
  }

  /** After the answer, like `turn_end`: the store holds what the session holds. */
  ingest(): void {
    ingestEntries(
      this.store,
      this.entries.map((e) => ({
        entryId: e.entryId,
        role: normalizeRole(e.role),
        text: e.text,
        timestamp: 0,
      })),
    );
  }

  /** Every message is sent, or stands in exactly one summary that is sent, in order. */
  private check(sent: readonly AssemblyMsg[], outcome: string): void {
    const at = `request ${this.requests.length} (${outcome})`;
    if (sent === this.raw) return;
    const kept = sent.slice(1);
    const cut = this.raw.length - kept.length;
    assert.deepEqual(kept, this.raw.slice(cut), `${at}: the tail is the session's own`);
    assert.notEqual(kept[0]?.role, "toolResult", `${at}: no result without its call`);
    if (outcome === "swap") {
      assert.ok(cut <= cutIndexFor(this.raw, this.keepRecent)!, `${at}: the tail keeps its size`);
    }
    const shown = [...String(sent[0]!.content).matchAll(/\[lcm:summary #(\d+) /g)];
    // A summary can also hold entries that left the session, such as an older
    // compaction's.
    const present = new Set(this.entries.map((e) => e.entryId));
    const covered = shown.flatMap((m) =>
      this.store
        .messagesByIds(this.store.coveredMessageIds(Number(m[1])))
        .map((row) => row.entryId)
        .filter((entryId) => present.has(entryId)),
    );
    const replaced = this.entries.slice(0, cut).filter(isIngestible);
    const rows = this.store.rowsOf(replaced.map((e) => e.entryId));
    assert.deepEqual(
      covered,
      replaced.map((e) => e.entryId).sort((a, b) => rows.get(a)! - rows.get(b)!),
      `${at}: the summaries hold what the tail does not, once and in order`,
    );
  }
}

const WINDOWS = [12_800, 25_600, 40_000];

/** Small seeded generator (mulberry32), so a failing session can be replayed. */
function dice(seed: number): (limit: number) => number {
  let a = seed;
  return (limit) => {
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) % limit;
  };
}

/** Plays one random session and throws at the first request that is wrong. */
export async function playRandomSession(seed: number): Promise<SimSession> {
  const roll = dice(seed);
  const slow = roll(3) === 0;
  const flaky = roll(4) === 0;
  const session = new SimSession({
    scale: 5,
    window: WINDOWS[roll(3)]!,
    passTakes: () => (slow ? 1 + roll(12) : 1),
    passFails: () => flaky && roll(2) === 0,
  });
  const say = (size: number) => "x".repeat(roll(10) === 0 ? 12_000 + roll(12_000) : roll(size));
  let front = "";
  let passes = 0;
  try {
    for (let t = 0; t < 60; t++) {
      const event = roll(60);
      if (event === 0) session.restart();
      if (event === 1) session.window = WINDOWS[roll(3)]!;
      if (event === 2) await session.compact();
      if (event === 3) await session.passOverAll();
      let free = event <= 2;
      session.add("user", `turn ${t} ${say(800)}`);
      const requests = 1 + (roll(2) === 0 ? 0 : roll(8));
      for (let r = 1; r <= requests; r++) {
        const sent = await session.request();
        if (!free && sent.outcome !== "swap") {
          assert.equal(sent.front, front, `turn ${t}: the front changed without a replacement`);
        }
        if (sent.outcome === "swap" || free) passes = session.passes;
        assert.ok(session.passes - passes <= 3, `turn ${t}: passes without a replacement`);
        free = false;
        front = sent.front;
        if (r === requests) {
          session.add("assistant", roll(12) === 0 ? "" : `answer ${say(1_800)}`);
          break;
        }
        const calls = 1 + roll(3);
        session.add(
          "assistant",
          Array.from({ length: calls }, (_, c) => ({
            type: "toolCall",
            id: `${t}.${r}.${c}`,
            name: "read",
            arguments: {},
          })),
        );
        for (let c = 0; c < calls; c++) session.add("toolResult", `result ${say(1_800)}`);
      }
      session.ingest();
    }
  } finally {
    session.store.close();
  }
  return session;
}
