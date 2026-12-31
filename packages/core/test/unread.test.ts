/** A message that is longer than what a summarizer reads. The summary has to say so, and
 * how to read the rest. */

import { describe, expect, it } from "vite-plus/test";

import {
  estimateTokens,
  expandView,
  LcmStore,
  type LlmComplete,
  runCompaction,
  runHeal,
  splitUnread,
  withUnread,
} from "../src/index.ts";

const same = (text: string): string => text;
const END = "build failed in step 7";
const long = (chars: number): string => `${"x".repeat(chars - END.length)}${END}`;

function setup(texts: readonly string[], answer = "about the build") {
  const store = new LcmStore(":memory:");
  const seen: string[] = [];
  const llm: LlmComplete = Object.assign(
    async (_prompt: string, text: string) => {
      seen.push(text);
      return answer;
    },
    { metrics: () => undefined },
  );
  const span = texts.map((text, i) => ({ entryId: `e${i}`, role: "user" as const, text }));
  const compact = (targetTokens: number) =>
    runCompaction(store, { span, targetTokens }, llm, { refuseCuts: true });
  return { store, seen, llm, compact };
}

/** Reads what the call in a line is about, as the reader behind that tool can do it. */
function readRest(store: LcmStore, text: string): string {
  const call = /lcm_expand_query\((\{.*\})\)\]/.exec(text)![1]!;
  const { entry_id: entryId, char_offset: charOffset = 0 } = JSON.parse(call) as {
    entry_id: string;
    char_offset?: number;
  };
  return expandView(store, same, { mode: "message", entryId, charOffset, maxChars: 100_000 }).text;
}

describe("a message that no summarizer has read to its end", () => {
  it("is named in the summary, with the call that reads the rest", async () => {
    const { store, compact } = setup(["short", long(44_060), "short too"]);
    const outcome = await compact(1_500);
    const text = outcome.kind === "stored" ? outcome.summaryText : "";
    expect(text).toContain(
      '[lcm:not-read characters 12,000 to 44,060 of 44,060: lcm_expand_query({"entry_id":"e1","char_offset":12000,"query":"rest","prompt":"What do characters 12,000 to 44,060 say?"})]',
    );
    const rest = readRest(store, text);
    expect(rest).toContain(END);
    expect(rest.match(/x/g)!.length).toBeGreaterThan(32_000);
    const [node] = store.allSummaries().filter((one) => one.text.includes("not-read"));
    expect(node!.tokens, "the line counts in the budget").toBe(estimateTokens(node!.text));
    store.close();
  });

  it("is a tool result, and its end is read as well as its beginning", async () => {
    const store = new LcmStore(":memory:");
    let seen = "";
    const llm: LlmComplete = async (_prompt, text) => {
      seen += text;
      return "about the build";
    };
    const text = `STARTED ${long(44_060 - 8)}`;
    const span = [{ entryId: "t", role: "toolResult" as const, text }];
    const outcome = await runCompaction(store, { span }, llm, { refuseCuts: true });
    expect(seen).toContain("STARTED");
    expect(seen).toContain(END);
    expect(seen.length, "no more than before").toBeLessThan(12_600);
    const summary = outcome.kind === "stored" ? outcome.summaryText : "";
    expect(summary).toContain(
      '[lcm:not-read characters 8,000 to 40,060 of 44,060: lcm_expand_query({"entry_id":"t","char_offset":8000,"query":"rest","prompt":"What do characters 8,000 to 40,060 say?"})]',
    );
    store.close();
  });

  it("is said of no message that was read whole", async () => {
    const { store, compact } = setup(["short", long(11_999)]);
    await compact(1_500);
    expect(store.allSummaries().some((node) => node.text.includes("not-read"))).toBe(false);
    store.close();
  });

  it("stays named when summaries are merged, the longest ones by name", async () => {
    const lengths = Array.from({ length: 40 }, (_, i) => 13_000 + i * 1_000);
    const { store, seen, compact } = setup(lengths.map(long), `about ${"it ".repeat(300)}`);
    const outcome = await compact(1_500);
    expect(outcome.kind === "stored" && outcome.condensedSummaryIds.length).toBeGreaterThan(0);
    const nodes = store.frontier("e0", "e39");
    expect(nodes.length).toBeLessThan(6);
    const all = nodes.map((node) => splitUnread(node.text).unread);
    const missing = all.flatMap(({ parts, more }) => [
      ...parts.map((part) => part.to - part.from),
      more.missing,
    ]);
    expect(missing.reduce((a, b) => a + b, 0)).toBe(
      lengths.reduce((sum, length) => sum + length - 12_000, 0),
    );
    expect(all.reduce((n, { parts, more }) => n + parts.length + more.messages, 0)).toBe(40);
    for (const { parts } of all) expect(parts.length).toBeLessThanOrEqual(5);
    expect(all.flatMap(({ parts }) => parts.map((part) => part.entryId))).toContain("e39");
    // The summarizer does not get the lines, so it cannot change or drop them.
    expect(seen.some((text) => text.includes("lcm:not-read"))).toBe(false);
    store.close();
  });

  it("can be read too when a single summary has more of them than it names", async () => {
    const { store, compact } = setup(Array.from({ length: 7 }, () => long(13_000)));
    const { token } = store.openRun();
    store.abandonRun(token);
    await compact(100_000);
    const nodes = store.allSummaries();
    const unread = nodes.map((node) => splitUnread(node.text).unread);
    const count = unread.reduce((n, { parts, more }) => n + parts.length + more.messages, 0);
    expect(count).toBe(7);
    const text = withUnread("t", {
      parts: Array.from({ length: 7 }, (_, i) => ({
        entryId: `e${i}`,
        from: 12_000,
        to: 13_000 + i,
        total: 13_000 + i,
      })),
      more: { messages: 0, missing: 0 },
    });
    // It holds for a summary of messages as well as for one of summaries.
    expect(text).toContain(
      "2,001 characters of 2 more messages: lcm_expand_query with the number of this summary as summary_id reads them]",
    );
    store.close();
  });

  it("is told of also when only cut text is left, without a model", async () => {
    const store = new LcmStore(":memory:");
    const llm: LlmComplete = () => Promise.reject(new Error("429"));
    const span = [{ entryId: "t", role: "toolResult" as const, text: long(44_060) }];
    await runCompaction(store, { span }, llm);
    const [node] = store.allSummaries();
    expect(node!.text.startsWith("[lcm:truncated]\n")).toBe(true);
    expect(splitUnread(node!.text).unread.parts).toMatchObject([{ from: 8_000, to: 40_060 }]);
    store.close();
  });

  it("is not named any more after a repair has read all of it", async () => {
    const { store, llm, compact } = setup(["short", long(44_060)]);
    await compact(1_500);
    const { repaired } = await runHeal(store, { targetTokens: 1_500 }, llm);
    expect(repaired.length).toBeGreaterThan(0);
    expect(store.allSummaries().some((node) => node.text.includes("not-read"))).toBe(false);
    store.close();
  });

  it("has a place in the call only where the stored form has the same places", async () => {
    const store = new LcmStore(":memory:");
    const llm: LlmComplete = async () => "about the build";
    const span = [
      { entryId: "a", role: "user" as const, text: long(20_000) },
      { entryId: "b", role: "user" as const, text: long(20_000), payload: "[{}]" },
    ];
    await runCompaction(store, { span }, llm, { refuseCuts: true });
    const all = store.allSummaries().flatMap((node) => splitUnread(node.text).unread.parts);
    expect(all.map(({ entryId, offset }) => [entryId, offset])).toEqual([
      ["a", 12_000],
      ["b", undefined],
    ]);
    store.close();
  });

  it("is told by the engine alone, not by a summarizer that repeats such a line", async () => {
    const line = `[lcm:not-read characters 1 to 2 of 3: lcm_expand_query({"entry_id":"x","query":"rest","prompt":"What?"})]`;
    const { store, compact } = setup([long(5_000), long(5_000)], `said\n\n${line}`);
    await compact(1_500);
    for (const node of store.allSummaries()) expect(node.text).toBe("said");
    store.close();
  });

  it("goes from a merged summary too when only one of its parts could be repaired", async () => {
    const texts = [long(30_000), long(400_000), ...Array.from({ length: 8 }, () => long(9_000))];
    const { store, llm, compact } = setup(texts, `about ${"it ".repeat(300)}`);
    await compact(1_500);
    const parents = () => store.allSummaries().filter((node) => node.kind === "condensed");
    const named = () =>
      parents().flatMap((node) => splitUnread(node.text).unread.parts.map((one) => one.entryId));
    expect(new Set(named())).toEqual(new Set(["e0", "e1"]));
    await runHeal(store, { targetTokens: 1_500, sourceTokens: 6_000 }, llm);
    expect(new Set(named())).toEqual(new Set(["e1"]));
    store.close();
  });

  it("is read back as it was written, also with an odd id", () => {
    const unread = {
      parts: [{ entryId: 'ses a:"b")', from: 12_000, to: 13_234, total: 13_234, offset: 12_000 }],
      more: { messages: 3, missing: 45_000 },
    };
    const text = "what was said\n\n[lcm:not-read is only a quote here]\nand more";
    expect(splitUnread(withUnread(text, unread))).toEqual({ text, unread });
    expect(splitUnread(text)).toEqual({
      text,
      unread: { parts: [], more: { messages: 0, missing: 0 } },
    });
  });
});
