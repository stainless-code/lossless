/**
 * Runs the real OpenCode v2 with the plugin of this checkout, in a home folder of its own.
 * The program isn't a dependency of this repo, so its path comes from `OPENCODE_BIN`.
 */
import { spawn } from "node:child_process";
import { mkdirSync, writeFileSync } from "node:fs";
import { createServer } from "node:net";
import type { AddressInfo } from "node:net";
import { join, resolve } from "node:path";

import { startModel, textOf } from "./model.ts";
import { untilExit } from "./pi.ts";
import type { Home } from "./pi.ts";

const SESSION = "ses_teashop";
const PASSWORD = "stand-in";
const PLUGIN = resolve(import.meta.dirname, "../../../packages/opencode/dist");

const freePort = (): Promise<number> =>
  new Promise((done) => {
    const server = createServer().listen(0, "127.0.0.1", () => {
      const { port } = server.address() as AddressInfo;
      server.close(() => done(port));
    });
  });

export async function startOpenCode({ home, project }: Home, program: string) {
  const model = await startModel();
  const folder = (name: string): string => {
    const path = join(home, name);
    mkdirSync(path, { recursive: true });
    return path;
  };
  const config = {
    $schema: "https://opencode.ai/config.json",
    model: "stand-in/model",
    update: "disable",
    plugins: [{ package: PLUGIN }],
    providers: {
      "stand-in": {
        name: "Stand-in",
        package: "@ai-sdk/openai-compatible",
        settings: { baseURL: model.url, apiKey: "none" },
        models: { model: { name: "Model", limit: { context: 128_000, output: 8000 } } },
      },
    },
  };
  writeFileSync(join(folder(".config/opencode"), "opencode.json"), JSON.stringify(config));
  const env = {
    PATH: process.env.PATH,
    HOME: home,
    TMPDIR: folder("tmp"),
    XDG_CONFIG_HOME: folder(".config"),
    XDG_DATA_HOME: folder(".local/share"),
    XDG_CACHE_HOME: folder(".cache"),
    XDG_STATE_HOME: folder(".local/state"),
  };
  const url = `http://127.0.0.1:${await freePort()}`;
  const server = spawn(program, ["serve", "--port", new URL(url).port], {
    cwd: project,
    env: { ...env, OPENCODE_SERVER_PASSWORD: PASSWORD },
    stdio: "ignore",
  });
  const kill = untilExit(() => server.kill());
  const authorization = `Basic ${Buffer.from(`opencode:${PASSWORD}`).toString("base64")}`;
  const post = (path: string, body: object): Promise<Response> =>
    fetch(url + path, {
      method: "POST",
      headers: { authorization, "content-type": "application/json" },
      body: JSON.stringify(body),
    });
  const until = async (what: string, isTrue: () => boolean | Promise<boolean>): Promise<void> => {
    for (let tries = 0; tries < 300; tries++) {
      if (await isTrue()) return;
      await new Promise((next) => setTimeout(next, 50));
    }
    throw new Error(`OpenCode: ${what} didn't happen in 15 seconds`);
  };
  await until("the start", async () => {
    const created = await post("/api/session", {
      id: SESSION,
      title: "Tea shop",
      model: { providerID: "stand-in", id: "model" },
      location: { directory: project },
      permissions: [{ action: "*", resource: "*", effect: "allow" }],
    }).catch(() => undefined);
    return created?.ok ?? false;
  });

  /** Sends something to the session and waits until the model has answered it with text. */
  const send = async (path: "command" | "prompt", body: object): Promise<void> => {
    const before = model.answers();
    const sent = await post(`/api/session/${SESSION}/${path}`, body);
    if (!sent.ok) throw new Error(`OpenCode: ${path} failed, ${await sent.text()}`);
    await until("the answer", () => model.answers() > before);
    await new Promise((next) => setTimeout(next, 250));
  };
  return {
    model,
    say: (text: string) => send("prompt", { text }),
    /** The answer of a command goes to the model as a message, so that is where it is read. */
    run: async (command: string, text = ""): Promise<string> => {
      await send("command", { name: command, text });
      const last = model.requests.findLast(({ kind }) => kind === "session")!;
      return textOf(last.messages.findLast(({ role }) => role === "user")!);
    },
    stop: async (): Promise<void> => {
      const closed = new Promise((done) => server.once("close", done));
      kill();
      await closed;
      model.stop();
    },
  };
}
