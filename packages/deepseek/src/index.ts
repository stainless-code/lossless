import type { Context } from "@deepseek-ai/cordis";
import type {} from "@deepseek-ai/dsh-session";
import type {} from "@deepseek-ai/dsh-workspace";
import z from "@deepseek-ai/schemastery";
import {
  appendMetricRow,
  DEFAULT_SUMMARY_TOKENS,
  SUMMARIZER_CALL_TOKENS,
  SUMMARIZER_PASS_TOKENS,
} from "lossless-core";

import { type CheckpointOptions, checkpoints } from "./checkpoint.ts";
import { defaultSidecarDir, expandPath } from "./default-sidecar-dir.ts";
import { Mirror } from "./mirror.ts";

export const name = "deepseek-lossless";

export const inject = ["sessions", "llm"];

export interface Config {
  /** Folder for the sidecars, one SQLite file per session. */
  sidecarDir?: string;
  /** Tokens that the summaries in one checkpoint may take together. */
  summaryTokens?: number;
  /** Models that write the summaries, `provider/model`, the first one that answers.
   * `auto` is the one that the harness would ask. */
  summarizer?: string[];
  /** Tokens that one summarizer request may cost. */
  summarizerTokensPerCall?: number;
  /** Tokens that all requests for one checkpoint may cost together. */
  summarizerTokensPerPass?: number;
  /** Tools whose results are shortened instead of summarized. */
  mechanicalTools?: string[];
}

export const Config: z<Config> = z.object({
  sidecarDir: z
    .string()
    .description(
      "Folder for the stored messages, one SQLite file per session. Default: `lossless` in the harness home (`~/.dsh/lossless`).",
    ),
  summaryTokens: z
    .natural()
    .min(1)
    .default(DEFAULT_SUMMARY_TOKENS)
    .description("Tokens that the summaries in one checkpoint may take together."),
  summarizer: z
    .array(z.string())
    .default(["auto"])
    .description(
      "Models that write the summaries, as `provider/model`. The next one is asked when one fails. `auto` is the model that the harness itself would ask.",
    ),
  summarizerTokensPerCall: z
    .natural()
    .min(1)
    .default(SUMMARIZER_CALL_TOKENS)
    .description("Tokens that one request to a summarizer may cost."),
  summarizerTokensPerPass: z
    .natural()
    .min(1)
    .default(SUMMARIZER_PASS_TOKENS)
    .description(
      "Tokens that all requests for one checkpoint may cost together. When more is missing, the harness writes its own summary.",
    ),
  mechanicalTools: z
    .array(z.string())
    .default([])
    .description("Tools whose calls and results are shortened instead of summarized."),
});

function optionsOf(config: Config): CheckpointOptions {
  const { summarizer, summarizerTokensPerCall, summarizerTokensPerPass, mechanicalTools } = config;
  return {
    summaryTokens: config.summaryTokens ?? DEFAULT_SUMMARY_TOKENS,
    ...(summarizer === undefined ? {} : { summarizer }),
    ...(summarizerTokensPerCall === undefined ? {} : { summarizerTokensPerCall }),
    ...(summarizerTokensPerPass === undefined ? {} : { summarizerTokensPerPass }),
    ...(mechanicalTools === undefined ? {} : { mechanicalTools }),
  };
}

/** Mount Lossless on a profile. One mount serves every session of the process: the
 * hooks are global, so the presets of the Web profile need no change. */
export function apply(ctx: Context, config: Config): void {
  const dir =
    config.sidecarDir === undefined || config.sidecarDir.trim().length === 0
      ? defaultSidecarDir()
      : expandPath(config.sidecarDir);
  const warn = (text: string): void => {
    ctx.logger.warn(text);
    // After its start the harness shows its log to nobody. This reaches the terminal.
    console.error(`${name}: ${text}`);
  };
  const mirror = new Mirror({
    dir,
    // A session that the store has let go of was written before.
    flush: async (session) => {
      if (ctx.sessions.get(session.id) === session) await ctx.sessions.flush(session);
    },
    warn,
  });
  ctx.effect(() => () => mirror.close(), "deepseek-lossless.mirror");
  ctx.on("session/created", (session) => mirror.read(session), { global: true });
  ctx.on("session/event", (session) => mirror.read(session), { global: true });
  ctx.on("session/disposed", (session) => void mirror.release(session), { global: true });
  ctx.on(
    "workspace/session-deleted",
    async ({ sessionIds }) => {
      for (const id of sessionIds) await mirror.forget(id);
    },
    { global: true },
  );
  ctx.on(
    "llm/stream",
    checkpoints({
      ctx,
      mirror,
      options: optionsOf(config),
      warn,
      record: (row) => appendMetricRow(dir, row),
    }),
    { global: true },
  );
  // Mounted while the harness runs: the sessions that are open already.
  for (const session of ctx.sessions.list()) mirror.read(session);
}
