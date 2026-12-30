import { mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { describe, expect, it } from "vite-plus/test";

import type { SessionMessageInfo } from "../src/host.ts";
import { setupOpencodeLossless } from "../src/plugin.ts";
import { fakeHost, tick } from "./support/opencode-fake.ts";

const SESSION = "ses_restart";
const CONTEXT_WINDOW = 10_000;
/** What every request holds besides its messages. */
const PROMPT_TOKENS = 500;
const size = (value: unknown) => Math.ceil(JSON.stringify(value).length / 4);

interface Row {
  readonly action?: string;
  readonly occupancy?: number;
  readonly tokensEstimated?: boolean;
}

/** One process of the host. The directory and the history outlive it. */
async function start(dir: string, history: SessionMessageInfo[]) {
  const host = fakeHost(
    {
      sidecarDir: dir,
      contextWindow: CONTEXT_WINDOW,
      keepRecentTokens: 1_500,
      summaryTokens: 300,
    },
    { history, generate: { text: () => Promise.resolve({ text: "a summary" }) } },
  );
  const cleanup = await setupOpencodeLossless(host.ctx, host.options);
  const rows = (): Row[] =>
    readFileSync(join(dir, "metrics.jsonl"), "utf8")
      .trim()
      .split("\n")
      .map((line) => JSON.parse(line) as Row & { kind: string })
      .filter((row) => row.kind === "projection");
  return {
    cleanup,
    history: host.history,
    /** Sends a request with this model and stores nothing. */
    async request(model = "model") {
      const event = {
        sessionID: SESSION,
        model: { providerID: "test", id: model },
        system: [{ type: "text", text: "s".repeat(PROMPT_TOKENS * 4) }],
        messages: host.history.map((message) => ({
          id: message.id,
          role: message.type,
          content: message.content ?? [{ type: "text", text: message.text }],
        })) as unknown[],
        options: {},
        agent: "build",
        tools: {},
      };
      await host.sessionHooks.context?.(event);
      for (let i = 0; i < 3; i++) await tick();
      return { messages: event.messages, row: rows().at(-1)! };
    },
    ask(id: number) {
      const text = `question ${id} ${"x".repeat(2_000)}`;
      host.sessionHooks.prompt?.({ sessionID: SESSION, messageID: `u${id}`, prompt: { text } });
      host.history.push({ id: `u${id}`, type: "user", text });
    },
    answer(id: string, sent: unknown[]) {
      const text = `answer ${id}`;
      host.history.push({
        id,
        type: "assistant",
        content: [{ type: "text", text }],
        tokens: { input: size(sent) + PROMPT_TOKENS },
      });
      host.events.push({
        id: `evt_${id}`,
        type: "session.text.ended",
        data: { sessionID: SESSION, assistantMessageID: id, ordinal: 0, text },
      });
    },
  };
}

type Process = Awaited<ReturnType<typeof start>>;

/** Two requests per turn, until the old part is replaced and that is answered. */
async function untilReplaced(process: Process): Promise<number> {
  for (let turn = 0; turn < 40; turn++) {
    process.ask(turn);
    for (const step of ["a", "b"]) {
      const { messages, row } = await process.request();
      process.answer(`${step}${turn}`, messages);
      if (row.action === "swap") return turn;
    }
  }
  throw new Error("nothing was replaced");
}

describe("a restart after a replacement", () => {
  it("measures the first request by what it would send, and replaces again", async () => {
    const dir = mkdtempSync(join(tmpdir(), "opencode-lossless-restart-"));
    const before = await start(dir, []);
    await untilReplaced(before);
    await before.cleanup();

    const after = await start(dir, before.history);
    const { messages, row } = await after.request();
    await after.cleanup();
    expect(row.action).toBe("swap");
    expect(row.tokensEstimated).toBe(true);
    expect(JSON.stringify(messages[0])).toContain("[LCM session memory");
    expect(size(messages)).toBeLessThan(0.7 * CONTEXT_WINDOW);
  });

  it("takes the count of the host again for the next request", async () => {
    const dir = mkdtempSync(join(tmpdir(), "opencode-lossless-restart-"));
    const before = await start(dir, []);
    const turn = await untilReplaced(before);
    await before.cleanup();

    const after = await start(dir, before.history);
    const first = await after.request();
    after.answer("again", first.messages);
    after.ask(turn + 1);
    const { row } = await after.request();
    await after.cleanup();
    expect(row.action).toBe("reapply");
    expect(row.tokensEstimated).toBeUndefined();
    expect(row.occupancy).toBeCloseTo((size(first.messages) + PROMPT_TOKENS) / CONTEXT_WINDOW, 3);
  });

  it("trusts the count when nothing was ever replaced", async () => {
    const dir = mkdtempSync(join(tmpdir(), "opencode-lossless-restart-"));
    const before = await start(dir, []);
    before.ask(0);
    const { messages } = await before.request();
    // A model that needs fewer tokens than the estimate says.
    before.answer("a0", messages.slice(0, 0));
    await before.cleanup();

    const after = await start(dir, before.history);
    const { row } = await after.request();
    await after.cleanup();
    expect(row.tokensEstimated).toBeUndefined();
    expect(row.occupancy).toBeCloseTo((PROMPT_TOKENS + 1) / CONTEXT_WINDOW, 3);
  });

  it("measures the full history when a model change drops the replacement", async () => {
    const dir = mkdtempSync(join(tmpdir(), "opencode-lossless-restart-"));
    const session = await start(dir, []);
    await untilReplaced(session);
    const { messages, row } = await session.request("other");
    await session.cleanup();
    expect(row.action).toBe("swap");
    expect(size(messages)).toBeLessThan(0.7 * CONTEXT_WINDOW);
  });
});
