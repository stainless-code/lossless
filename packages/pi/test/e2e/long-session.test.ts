/** The real Pi through many compactions of one session, with a stand-in model. Every
 * message has a mark. After each compaction the next request has to show the mark of every
 * message that Pi has dropped, in our summary or in the one that Pi writes itself.
 *
 * `LCM_E2E_ROUNDS` makes the session longer, `LCM_E2E_REPORT` names a file for a line about
 * each compaction, and `LCM_E2E_EXTENSION` runs another build of the package. */

import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import {
  appendFileSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { createServer } from "node:http";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

import { test } from "vite-plus/test";

const HERE = dirname(fileURLToPath(import.meta.url));
const PACKAGE_DIR = dirname(dirname(HERE));
const PI_MAIN = createRequire(join(PACKAGE_DIR, "package.json")).resolve.paths("x")!;
const PI_BIN = PI_MAIN.map((dir) =>
  join(dir, "@earendil-works", "pi-coding-agent", "dist", "bundle", "cli.js"),
).find((path) => {
  try {
    return readFileSync(path).length > 0;
  } catch {
    return false;
  }
})!;
const EXTENSION = process.env["LCM_E2E_EXTENSION"] ?? join(PACKAGE_DIR, "src", "index.ts");
const ROUNDS = Number(process.env["LCM_E2E_ROUNDS"] ?? 8);
const PER_ROUND = 4;

const marksIn = (text: string): string[] => [...new Set(text.match(/<m\d+>/g) ?? [])];

interface Model {
  isDown: boolean;
  /** Requests for a summary: of ours, and of Pi. */
  ours: number;
  pi: number;
  talk: string;
}

async function startModel(model: Model): Promise<{ port: number; close: () => void }> {
  const server = createServer((request, response) => {
    let raw = "";
    request.on("data", (part: Buffer) => (raw += part.toString("utf8")));
    request.on("end", () => {
      const isOurs = raw.includes("<conversation_chunk>");
      const isPi = !isOurs && !raw.includes("inside pi, a coding agent harness");
      if (isOurs) model.ours += 1;
      if (isPi) model.pi += 1;
      if (isOurs && model.isDown) {
        response.writeHead(429, { "content-type": "application/json" });
        response.end('{"error":{"message":"429 too many requests"}}');
        return;
      }
      if (!isOurs && !isPi) model.talk = raw;
      const text = isOurs
        ? `ours: ${marksIn(raw).join(" ")} ${"word ".repeat(120)}`
        : isPi
          ? `Pi: ${marksIn(raw).join(" ")} ${"word ".repeat(2_400)}`
          : "noted";
      const line = (delta: object, finish: string | null, usage?: object): string =>
        `data: ${JSON.stringify({
          id: "x",
          object: "chat.completion.chunk",
          created: 0,
          model: "mock-1",
          choices: [{ index: 0, delta, finish_reason: finish }],
          ...(usage === undefined ? {} : { usage }),
        })}\n\n`;
      const prompt = Math.ceil(raw.length / 4);
      response.writeHead(200, { "content-type": "text/event-stream" });
      response.write(line({ role: "assistant", content: text }, null));
      response.write(
        line({}, "stop", { prompt_tokens: prompt, completion_tokens: 5, total_tokens: prompt + 5 }),
      );
      response.end("data: [DONE]\n\n");
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  assert.ok(address !== null && typeof address === "object");
  return { port: address.port, close: () => server.close() };
}

/** Pi in its RPC mode, with a home of its own. */
function startPi(home: string, port: number) {
  const args = [PI_BIN, "--mode", "rpc", "--no-extensions", "-e", EXTENSION];
  args.push("-e", join(HERE, "mock-provider.ts"), "--provider", "mock", "--model", "mock-1");
  args.push("--session-dir", join(home, "sessions"), "--offline", "--no-context-files");
  args.push("--no-skills", "--no-prompt-templates");
  const child = spawn(process.execPath, args, {
    cwd: home,
    stdio: ["pipe", "pipe", "pipe"],
    env: {
      ...process.env,
      HOME: home,
      LCM_E2E_BASE_URL: `http://127.0.0.1:${port}/v1`,
      LCM_E2E_API_KEY: "k",
      LCM_E2E_WINDOW: "200000",
    },
  });
  let said = "";
  let buffer = "";
  let isOver = false;
  const waiting = new Set<(event?: Record<string, unknown>) => void>();
  child.stderr.on("data", (part: Buffer) => (said += part.toString("utf8")));
  child.stdout.on("data", (part: Buffer) => {
    buffer += part.toString("utf8");
    const lines = buffer.split("\n");
    buffer = lines.pop() ?? "";
    for (const line of lines.filter((one) => one.trim())) {
      const event = JSON.parse(line) as Record<string, unknown>;
      for (const look of waiting) look(event);
    }
  });
  const ended = new Promise<void>((resolve) => {
    child.on("close", () => {
      isOver = true;
      for (const look of waiting) look();
      resolve();
    });
  });
  return {
    /** Send it, and wait for the event that ends it. */
    ask: (command: object, isDone: (event: Record<string, unknown>) => boolean) =>
      new Promise<Record<string, unknown>>((resolve, reject) => {
        const look = (event?: Record<string, unknown>): void => {
          if (event === undefined) reject(new Error(`Pi has ended: ${said}`));
          else if (isDone(event)) resolve(event);
          else return;
          waiting.delete(look);
        };
        waiting.add(look);
        if (isOver) look();
        else child.stdin.write(`${JSON.stringify(command)}\n`);
      }),
    stop: async () => {
      child.stdin.end();
      child.kill();
      await ended;
    },
  };
}

async function longSession(downAt: readonly number[]): Promise<void> {
  const home = mkdtempSync(join(tmpdir(), "lcm-long-"));
  mkdirSync(join(home, ".pi", "agent"), { recursive: true });
  writeFileSync(
    join(home, ".pi", "agent", "settings.json"),
    JSON.stringify({ compaction: { keepRecentTokens: 2_500 } }),
  );
  const model: Model = { isDown: false, ours: 0, pi: 0, talk: "" };
  const server = await startModel(model);
  const pi = startPi(home, server.port);
  let said = 0;
  const say = async (): Promise<void> => {
    said += 1;
    const message = `${"word ".repeat(500)}<m${said}> ${"word ".repeat(500)}`;
    await pi.ask({ type: "prompt", message }, (event) => event["type"] === "agent_settled");
  };
  try {
    for (let round = 1; round <= ROUNDS; round += 1) {
      for (let i = 0; i < PER_ROUND; i += 1) await say();
      model.isDown = downAt.includes(round);
      model.ours = 0;
      model.pi = 0;
      const answer = await pi.ask(
        { type: "compact", id: `c${round}` },
        (event) => event["type"] === "response" && event["command"] === "compact",
      );
      assert.equal(answer["success"], true, JSON.stringify(answer));
      await say();
      const summary = (answer["data"] as { summary: string }).summary;
      const visible = marksIn(model.talk).length;
      if (process.env["LCM_E2E_REPORT"]) {
        appendFileSync(
          process.env["LCM_E2E_REPORT"],
          `${downAt.length > 0 ? "failing" : "healthy"}\t${round}\t${model.pi > 0 ? "Pi" : "ours"}\t${Math.ceil(summary.length / 4)} tokens\t${visible} of ${said} visible\t${model.ours} requests of ours, ${model.pi} of Pi\n`,
        );
        continue;
      }
      assert.equal(visible, said, `round ${round}: messages the model can still see`);
      assert.equal(model.pi > 0, model.isDown, `round ${round}: who writes the summary`);
      if (!model.isDown) assert.ok(summary.length / 4 < 3_500, `round ${round}: its size`);
    }
    const files = readdirSync(join(home, "sessions"), { recursive: true }) as string[];
    const file = files.find((name) => name.endsWith(".jsonl"))!;
    const lines = readFileSync(join(home, "sessions", file), "utf8")
      .trim()
      .split("\n");
    const first = lines
      .map((line) => JSON.parse(line) as { type: string; message?: { role: string } })
      .find((entry) => entry.type === "message");
    // Our other tests build their branches like this. If Pi changes it, they have to follow.
    assert.equal(first?.message?.role, "system");
  } finally {
    await pi.stop();
    server.close();
    rmSync(home, { recursive: true, force: true });
  }
}

const DOWN = (process.env["LCM_E2E_DOWN"] ?? "3").split(",").map(Number);
test.concurrent(
  "e2e: many compactions in the real Pi lose no message",
  () => longSession([]),
  600_000,
);
test.concurrent(
  "e2e: neither do they when the summarizer fails in between",
  () => longSession(DOWN),
  600_000,
);
