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

/** Runs the call that a line names. */
function readRest(store: LcmStore, text: string): string {
  const call = /lcm_expand\(entry_id: "(.*?)"(?:, char_offset: (\d+))?\)/.exec(text)!;
  const [entryId, charOffset] = [call[1]!, Number(call[2] ?? 0)];
  return expandView(store, same, { mode: "message", entryId, charOffset, maxChars: 100_000 }).text;
}

describe("a message that no summarizer has read to its end", () => {
  it("is named in the summary, with the call that reads the rest", async () => {
    const { store, compact } = setup(["short", long(44_060), "short too"]);
    const outcome = await compact(1_500);
    const text = outcome.kind === "stored" ? outcome.summaryText : "";
    expect(text).toContain(
      '[lcm:not-read characters 12,000 to 44,060 of 44,060: lcm_expand(entry_id: "e1", char_offset: 12000) reads them]',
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
      '[lcm:not-read characters 8,000 to 40,060 of 44,060: lcm_expand(entry_id: "t", char_offset: 8000) reads them]',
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

  it("is not named any more after a repair has read all of it", async () => {
    const { store, llm, compact } = setup(["short", long(44_060)]);
    await compact(1_500);
    const { repaired } = await runHeal(store, { targetTokens: 1_500 }, llm);
    expect(repaired.length).toBeGreaterThan(0);
    expect(store.allSummaries().some((node) => node.text.includes("not-read"))).toBe(false);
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
