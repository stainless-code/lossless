/**
 * Runs the real Pi, with the Lossless of this checkout or without it. It gets a home
 * folder of its own, so it never sees the sessions, the settings or the keys of whoever
 * starts this.
 */
import { spawn } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { createInterface } from "node:readline";

import { LcmStore } from "../../../packages/core/dist/index.mjs";
import { startModel } from "./model.ts";
import type { Progress } from "./model.ts";
import { writeProject } from "./project.ts";

const packages = resolve(import.meta.dirname, "../../../packages");
export const PI = join(
  packages,
  "pi/node_modules/@earendil-works/pi-coding-agent/dist/bundle/cli.js",
);
/** The folder that Pi names to its model, for its documentation. */
const PI_FOLDER = realpathSync(resolve(PI, "../../.."));
const LOSSLESS = join(packages, "pi/dist/index.mjs");

const OPTIONS =
  "--mode rpc --offline --no-extensions --no-context-files --no-skills --provider stand-in --model model".split(
    " ",
  );

/** Pi reads its providers from extensions. This one leads to the stand-in. */
const PROVIDER = `export default (pi) => pi.registerProvider("stand-in", {
  name: "Stand-in", baseUrl: process.env.STAND_IN_URL, apiKey: "$STAND_IN_KEY", api: "openai-completions",
  models: [{ id: "model", name: "Model", reasoning: false, input: ["text"],
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }, contextWindow: 128000, maxTokens: 8000 }],
});`;

/** Nothing stays behind, also when a recording fails. */
const cleanups = new Set<() => void>();
process.once("exit", () => cleanups.forEach((clean) => clean()));

export function untilExit(clean: () => void): () => void {
  cleanups.add(clean);
  return () => {
    cleanups.delete(clean);
    clean();
  };
}

/** A home folder and a project that live as long as the recording. */
export function makeHome() {
  const home = mkdtempSync(join(tmpdir(), "lossless-site-"));
  const project = join(home, "tea-shop");
  mkdirSync(project);
  writeProject(project);
  writeFileSync(join(home, "provider.mjs"), PROVIDER);
  return {
    home,
    project,
    /** Where the home folder is, as the agents write it. */
    folders: [home, realpathSync(home)],
    remove: untilExit(() => rmSync(home, { recursive: true, force: true })),
  };
}

export type Home = ReturnType<typeof makeHome>;

/** Lossless notes when it begins with summaries, each answer it reads, and the end. */
function progressOf({ home }: Home): Progress {
  const folder = join(home, ".pi/agent/lcm");
  const log = join(folder, "metrics.jsonl");
  const isLive = (name: string): boolean => {
    const store = new LcmStore(join(folder, name), { queryOnly: true });
    try {
      return store.hasLiveRun();
    } finally {
      store.close();
    }
  };
  return {
    isSummarizing: () =>
      existsSync(folder) &&
      readdirSync(folder)
        .filter((name) => name.endsWith(".db"))
        .some(isLive),
    read: () =>
      existsSync(log)
        ? readFileSync(log, "utf8").split('"kind":"summarizer-usage"').length -
          1
        : 0,
  };
}

export async function startPi(
  place: Home,
  {
    lossless,
    tools = [],
    isContinued = false,
  }: { lossless: boolean; tools?: string[]; isContinued?: boolean },
) {
  const { home, project, folders } = place;
  const model = await startModel([...folders, PI_FOLDER], progressOf(place));
  const child = spawn(
    process.execPath,
    [
      PI,
      ...OPTIONS,
      ...(isContinued ? ["--continue"] : []),
      ...(lossless ? ["-e", LOSSLESS] : []),
      // Pi has more tools than it offers by itself.
      ...(tools.length > 0
        ? ["--tools", tools.map((name) => `+${name}`).join()]
        : []),
      "-e",
      join(home, "provider.mjs"),
    ],
    {
      cwd: project,
      stdio: ["pipe", "pipe", "inherit"],
      env: {
        PATH: process.env.PATH,
        HOME: home,
        STAND_IN_URL: model.url,
        STAND_IN_KEY: "none",
      },
    },
  );

  const kill = untilExit(() => child.kill());

  const shown: string[] = [];
  let settled: (() => void) | undefined;
  let answered: (() => void) | undefined;
  createInterface({ input: child.stdout }).on("line", (line) => {
    const event = JSON.parse(line) as Record<string, unknown>;
    if (event.type === "extension_ui_request" && event.method === "notify") {
      shown.push(String(event.message));
    }
    if (event.type === "agent_settled") settled?.();
    if (event.type === "response" && event.command === "prompt") answered?.();
  });
  const write = (message: string): void => {
    child.stdin.write(`${JSON.stringify({ type: "prompt", message })}\n`);
  };

  return {
    model,
    /** Types a message and waits until Pi has nothing left to do. */
    say: (text: string) =>
      new Promise<void>((done) => {
        settled = done;
        write(text);
      }),
    /** Runs a command of Lossless and gives back what Pi shows. */
    run: async (command: string): Promise<string> => {
      shown.length = 0;
      await new Promise<void>((done) => {
        answered = done;
        write(command);
      });
      return shown.join("\n");
    },
    stop: async (): Promise<void> => {
      const closed = new Promise((done) => child.once("close", done));
      kill();
      await closed;
      model.stop();
    },
  };
}
