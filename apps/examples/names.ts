/**
 * The tools and models that Pi and OpenCode really have, asked in a home of its own. An
 * example that names another one does nothing for the reader, and nobody would see why.
 */
import { execFileSync } from "node:child_process";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";

import { startOpenCode } from "./session/opencode.ts";
import { makeHome, PI, startPi } from "./session/pi.ts";

export interface Names {
  tools: string[];
  /** Of the models in the examples, those that the program lists. */
  models: string[];
}

/** Every `provider/model` of a text. */
export const modelsIn = (text: string): string[] => [
  ...new Set(
    [...text.matchAll(/\b(?:anthropic|openai|google)\/[a-z][\w.-]*\w/gu)].map(
      ([name]) => name,
    ),
  ),
];

/** Those of all pages, and of the files with settings that are printed there. */
export const usedModels = (): string[] =>
  modelsIn(
    ["../docs/content", "settings"]
      .map((folder) => join(import.meta.dirname, folder))
      .flatMap((folder) =>
        readdirSync(folder, { recursive: true, encoding: "utf8" })
          .filter((file) => /\.(?:mdx|json)$/u.test(file))
          .map((file) => readFileSync(join(folder, file), "utf8")),
      )
      .join("\n"),
  ).toSorted();

/** Without a key, a program doesn't list the models of a provider. These open nothing. */
const KEYS = {
  ANTHROPIC_API_KEY: "none",
  OPENAI_API_KEY: "none",
  GEMINI_API_KEY: "none",
};

const known = (list: string): string[] => {
  const names = new Set(
    list
      .split("\n")
      .map((line) => line.trim().split(/\s+/u).slice(0, 2))
      .flatMap(([provider = "", model]) => [provider, `${provider}/${model}`]),
  );
  return usedModels().filter((name) => names.has(name));
};

export async function namesInPi(): Promise<Names> {
  const place = makeHome();
  const pi = await startPi(place, {
    lossless: false,
    tools: ["ls", "grep", "find"],
  });
  try {
    await pi.say("Which tools do you have?");
    const list = execFileSync(process.execPath, [PI, "--list-models"], {
      encoding: "utf8",
      env: { PATH: process.env.PATH, HOME: place.home, ...KEYS },
    });
    return { tools: [...pi.model.tools].toSorted(), models: known(list) };
  } finally {
    await pi.stop();
    place.remove();
  }
}

export async function namesInOpenCode(program: string): Promise<Names> {
  const place = makeHome();
  const opencode = await startOpenCode(place, program);
  const env = { PATH: process.env.PATH, HOME: place.home, ...KEYS };
  const ask = (...args: string[]): string =>
    execFileSync(program, args, { cwd: place.home, encoding: "utf8", env });
  try {
    await opencode.say("Which tools do you have?");
    const list = ask("models");
    return {
      tools: [...opencode.model.tools]
        .filter((name) => !name.startsWith("lcm_"))
        .toSorted(),
      models: known(list),
    };
  } finally {
    // Asking for the models has started its server in the background.
    ask("service", "stop");
    await opencode.stop();
    place.remove();
  }
}
