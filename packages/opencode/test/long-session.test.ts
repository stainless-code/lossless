/** Many compactions in one session. OpenCode hands the plugin only what came after the
 * last one, and sends that one as its text plus the newest messages word for word. Every
 * message has a mark that the model has to see afterwards. */

import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { estimateTokens, LcmStore, resetSummarizerState } from "lossless-core";
import { describe, expect, it } from "vite-plus/test";

import type { SessionCompactionEvent, SessionMessageInfo } from "../src/host.ts";
import { setupOpencodeLossless } from "../src/plugin.ts";
import { fakeHost } from "./support/opencode-fake.ts";

const marksIn = (text: string): string[] => [...new Set(text.match(/<m\d+>/g) ?? [])];
const textOf = (message: SessionMessageInfo): string =>
  message.text ?? (message.content as Array<{ text: string }>)[0]!.text;

class Session {
  readonly dir = mkdtempSync(join(tmpdir(), "opencode-lossless-long-"));
  readonly model = { isDown: false, asked: 0 };
  /** Everything ever said, as OpenCode keeps it. */
  readonly #all: SessionMessageInfo[] = [];
  #host: ReturnType<typeof fakeHost> | undefined;
  #stop: (() => Promise<void>) | undefined;
  said = 0;
  /** How many of the newest messages the host keeps when it writes the summary. */
  kept = 2;
  quote = "";
  readonly id: string;
  constructor(id = "ses_long") {
    this.id = id;
  }

  async start(): Promise<void> {
    // A model that has failed rests for a while, across all sessions.
    resetSummarizerState();
    this.#host = fakeHost(
      { sidecarDir: this.dir, contextWindow: 200_000, keepRecentTokens: 2_500 },
      {
        history: this.#shown(),
        generate: {
          text: (...args: unknown[]) => {
            this.model.asked += 1;
            const marks = marksIn(JSON.stringify(args)).join(" ");
            return this.model.isDown
              ? Promise.reject(new Error("429 too many requests"))
              : Promise.resolve({ text: `ours: ${marks} ${"word ".repeat(300)}` });
          },
        },
      },
    );
    this.#stop = await setupOpencodeLossless(this.#host.ctx, this.#host.options);
  }

  async stop(): Promise<void> {
    await this.#stop?.();
    this.#host = undefined;
  }

  end(): Promise<void> {
    return this.stop().finally(() => rmSync(this.dir, { recursive: true, force: true }));
  }

  /** From the last compaction on, as `session.context` answers. */
  #shown(): SessionMessageInfo[] {
    return this.#all.slice(
      Math.max(
        0,
        this.#all.findLastIndex((m) => m.type === "compaction"),
      ),
    );
  }

  get last(): SessionMessageInfo {
    return this.#all.findLast((message) => message.type === "compaction")!;
  }

  /** What the model gets for the compaction: its text, and the kept messages. */
  outgoing(): string {
    const at = this.#all.indexOf(this.last);
    const kept = this.#all.findIndex((m) => m.id === this.last.metadata?.["keepID"]);
    const recent = kept < 0 ? [] : this.#all.slice(kept, at).filter((m) => m.type !== "compaction");
    return `<conversation-checkpoint>\n<summary>\n${this.last.summary}\n</summary>\n\n<recent-context>\n${recent.map(textOf).join("\n")}\n</recent-context>\n</conversation-checkpoint>`;
  }

  say(count: number): void {
    for (let i = 0; i < count; i += 1) {
      this.said += 1;
      const text = `${"word ".repeat(500)}<m${this.said}> ${"word ".repeat(500)}`;
      const id = `msg_${this.id}_${this.said}`;
      this.#all.push(
        this.said % 2 === 1
          ? { id, type: "user", text }
          : { id, type: "assistant", finish: "stop", content: [{ type: "text", text }] },
      );
    }
  }

  /** Something that the host puts beside the conversation. */
  note(type: "synthetic" | "skill", text: string): void {
    this.#all.push({ id: `msg_${this.id}_n${this.#all.length}`, type, text });
  }

  /** Back to before a message, also behind compactions. */
  undoFrom(first: number): void {
    const at = this.#all.findIndex((message) => message.id.endsWith(`_${first}`));
    const gone = new Set(this.#all.splice(at).map((message) => message.id));
    const store = new LcmStore(join(this.dir, `${this.id}.sqlite`));
    const ids = store.entryMarks().map((mark) => mark.entryId);
    store.setRemoved(
      ids.filter((id) => gone.has(id.split(":")[2]!)),
      1,
    );
    store.close();
  }

  /** The plugin has its say, and then nothing comes of it. */
  async compactInVain(): Promise<void> {
    const isDown = this.model.isDown;
    this.model.isDown = true;
    await this.compact();
    this.model.isDown = isDown;
    this.#all.pop();
  }

  async compact(hostTokens = 1_000) {
    // As the host has it while it asks: at the end, the compaction that is being made.
    const id = `msg_${this.id}_c${this.#all.length}`;
    const shown = this.#shown();
    const asked = this.model.asked;
    const event: SessionCompactionEvent = {
      sessionID: this.id,
      model: { providerID: "test", id: "model" },
      system: [],
      options: {},
      agent: "build",
      tools: {},
      messages: shown.map((message) => ({
        id: message.id,
        role: message.type === "assistant" ? "assistant" : "user",
        content: [
          { type: "text", text: message.type === "compaction" ? this.outgoing() : textOf(message) },
        ],
      })),
    };
    if (this.#host !== undefined) {
      const running = { id, type: "compaction", status: "running" };
      this.#host.history.splice(0, Number.POSITIVE_INFINITY, ...shown, running);
      await this.#host.sessionHooks.compaction?.(event);
    }
    const messages = this.#all.filter((message) => message.type !== "compaction");
    const { result } = event;
    this.#all.push({
      id,
      type: "compaction",
      status: "completed",
      summary:
        result?.summary ??
        `HOST ${this.quote} ${messages.slice(0, -this.kept).map(textOf).flatMap(marksIn).join(" ")} ${"text ".repeat((hostTokens * 4) / 5)}`,
      metadata: result?.metadata ?? { keepID: messages.at(-this.kept)!.id },
    });
    const seen = new Set(marksIn(this.outgoing()));
    return {
      isOurs: result !== undefined,
      text: this.last.summary!,
      tokens: estimateTokens(this.last.summary!),
      asked: this.model.asked - asked,
      missing: messages.flatMap((m) => marksIn(textOf(m))).filter((mark) => !seen.has(mark)),
    };
  }
}

async function withSession(
  run: (session: Session) => Promise<void>,
  session = new Session(),
): Promise<void> {
  await session.start();
  try {
    await run(session);
  } finally {
    await session.end();
  }
}

describe("many compactions of one session", () => {
  it("lose nothing, and the text does not grow", () =>
    withSession(async (session) => {
      for (let round = 1; round <= 25; round += 1) {
        session.say(6);
        const { isOurs, missing, tokens, asked } = await session.compact();
        expect({ round, isOurs, missing }).toEqual({ round, isOurs: true, missing: [] });
        expect(tokens, `round ${round}`).toBeLessThan(4_000);
        expect(asked, `round ${round}`).toBeLessThan(14);
      }
    }));

  it.each([
    [1, 1_000],
    [1, 13_000],
    [5, 3_000],
    [5, 13_000],
  ])("take over again after round %i, with %i tokens of the host", (down, hostTokens) =>
    withSession(async (session) => {
      for (let round = 1; round <= 9; round += 1) {
        session.say(6);
        session.model.isDown = round === down;
        const { isOurs, missing, text, tokens } = await session.compact(hostTokens);
        expect({ round, isOurs, missing }).toEqual({ round, isOurs: round !== down, missing: [] });
        if (round === down) continue;
        expect(text, `round ${round}`).not.toContain("HOST");
        expect(tokens, `round ${round}`).toBeLessThan(4_000);
      }
    }),
  );

  it("replace the text that older versions have put into itself", () =>
    withSession(async (session) => {
      let old = "";
      for (let round = 1; round <= 5; round += 1) {
        session.say(6);
        await session.compact();
        // They took the last one as it was sent, and put the new summaries behind it.
        const last = session.last as { summary: string };
        last.summary = old === "" ? last.summary : `${old}\n\n${last.summary}`;
        old = session.outgoing();
      }
      const before = estimateTokens(session.last.summary!);
      session.say(6);
      const { isOurs, missing, tokens } = await session.compact();
      expect({ isOurs, missing }).toEqual({ isOurs: true, missing: [] });
      expect(before).toBeGreaterThan(10_000);
      expect(tokens).toBeLessThan(4_000);
    }));

  it("keep messages that only the host has seen, also behind one that is stored", () =>
    withSession(async (session) => {
      session.say(6);
      await session.compact();
      session.say(6);
      await session.compact();
      await session.stop();
      session.say(3);
      // What it keeps begins with one that the plugin has stored.
      session.kept = 5;
      session.quote = /\[lcm:summary #.*\]/.exec(session.outgoing())![0];
      await session.compact();
      session.kept = 2;
      session.quote = "";
      await session.start();
      for (let round = 1; round <= 5; round += 1) {
        session.say(6);
        const { isOurs, missing } = await session.compact();
        expect({ round, isOurs, missing }).toEqual({ round, isOurs: true, missing: [] });
      }
    }));

  it("keep messages said after a compaction that failed, once the plugin was off", () =>
    withSession(async (session) => {
      session.say(6);
      await session.compact();
      session.say(6);
      await session.compactInVain();
      await session.stop();
      session.say(4);
      session.kept = 8;
      await session.compact();
      session.kept = 2;
      await session.start();
      for (let round = 1; round <= 4; round += 1) {
        session.say(6);
        const { isOurs, missing } = await session.compact();
        expect({ round, isOurs, missing }).toEqual({ round, isOurs: true, missing: [] });
      }
    }));

  it("do not bring back what was undone, also behind two compactions", () =>
    withSession(async (session) => {
      for (let round = 1; round <= 2; round += 1) {
        session.say(8);
        await session.compact();
      }
      session.say(4);
      session.undoFrom(8);
      for (let round = 1; round <= 3; round += 1) {
        session.say(8);
        const { text } = await session.compact();
        const undone = Array.from({ length: 13 }, (_, i) => `<m${i + 8}>`);
        expect(marksIn(text).filter((mark) => undone.includes(mark))).toEqual([]);
      }
    }));

  it("tell of what the host has put beside the conversation", () =>
    withSession(async (session) => {
      session.say(3);
      session.note("synthetic", "Never touch the folder <m901>.");
      session.say(3);
      await session.compact();
      session.say(4);
      session.note("skill", "How to release: <m902>.");
      session.say(2);
      session.note("synthetic", "The build is <m903>.");
      for (let round = 1; round <= 5; round += 1) {
        await session.compact();
        const seen = marksIn(session.outgoing());
        for (const mark of round === 1 ? ["<m901>"] : ["<m901>", "<m902>", "<m903>"]) {
          expect(seen, `round ${round}`).toContain(mark);
        }
        session.say(6);
      }
    }));

  it("keep the text of the host when messages were said and dropped without the plugin", () =>
    withSession(async (session) => {
      session.say(6);
      await session.compact();
      await session.stop();
      session.say(6);
      await session.compact();
      await session.start();
      const sizes: number[] = [];
      for (let round = 1; round <= 10; round += 1) {
        session.say(6);
        const { isOurs, missing, text, tokens } = await session.compact();
        expect({ round, isOurs, missing }).toEqual({ round, isOurs: true, missing: [] });
        expect(text).toContain("HOST");
        sizes.push(tokens);
      }
      expect(Math.max(...sizes)).toBeLessThan(8_000);
    }));

  it("keep the text of the host when an older version has written one in between", () =>
    withSession(async (session) => {
      session.say(6);
      await session.compact();
      await session.stop();
      session.say(6);
      await session.compact();
      await session.start();
      session.say(6);
      await session.compact();
      // 0.1.12 puts the last one as it was sent in front of its own, and does not say so.
      const sent = session.outgoing();
      session.say(6);
      await session.compact();
      const last = session.last as { summary: string; metadata: Record<string, unknown> };
      const { front, ...metadata } = last.metadata as { front: { chars: number } };
      Object.assign(last, {
        summary: `${sent}\n\n${last.summary.slice(front.chars)}`,
        metadata,
      });
      for (let round = 1; round <= 4; round += 1) {
        session.say(6);
        const { isOurs, missing } = await session.compact();
        expect({ round, isOurs, missing }).toEqual({ round, isOurs: true, missing: [] });
      }
    }));

  it("keep the text that came with a copy of another session", async () => {
    const first = new Session("ses_first");
    let copied: SessionMessageInfo | undefined;
    await withSession(async (session) => {
      session.say(6);
      await session.compact();
      session.say(6);
      await session.compact();
      copied = session.last;
    }, first);
    await withSession(async (session) => {
      // The plugin has not seen how the copy was made.
      await session.stop();
      session.say(12);
      await session.compact();
      // As OpenCode copies it: the ids of the messages are new, the rest is the same.
      const keepID = String(copied?.metadata?.["keepID"]).replace("ses_first", "ses_second");
      const metadata = { ...copied?.metadata, keepID };
      Object.assign(session.last, copied, { id: session.last.id, metadata });
      const text = session.last.summary!;
      await session.start();
      const sizes: number[] = [];
      for (let round = 1; round <= 4; round += 1) {
        session.say(6);
        const { isOurs, missing, text: next, tokens } = await session.compact();
        sizes.push(tokens);
        expect({ round, isOurs, missing }).toEqual({ round, isOurs: true, missing: [] });
        expect(next).toContain(text);
      }
      // The copied text, the messages behind it, and ours up to twice the budget.
      expect(Math.max(...sizes), sizes.join(" ")).toBeLessThan(sizes[0]! + 3_500);
    }, new Session("ses_second"));
  });
});
