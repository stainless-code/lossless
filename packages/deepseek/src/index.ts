import type { Context } from "@deepseek-ai/cordis";
import type { Session } from "@deepseek-ai/dsh-session";
// Types only: they name the services of the harness.
import type {} from "@deepseek-ai/dsh-session-persistence";
import type {} from "@deepseek-ai/dsh-workspace";
import z from "@deepseek-ai/schemastery";
import {
  appendMetricRow,
  DEFAULT_SUMMARY_TOKENS,
  DEFAULT_SWAP_RATIO,
  SUMMARIZER_CALL_TOKENS,
  SUMMARIZER_PASS_TOKENS,
} from "lossless-core";

import { checkpoints } from "./checkpoint.ts";
import { registerCommand } from "./commands.ts";
import { defaultSidecarDir, expandPath } from "./default-sidecar-dir.ts";
import { Mirror, type SessionFiles } from "./mirror.ts";
import { type PrepareOptions, Preparer } from "./prepare.ts";
import { registerTools } from "./tools.ts";

export const name = "deepseek-lossless";

export const inject = ["sessions", "llm"];

/** Problems that `/lcm status` can show, the newest ones. */
const KEPT_PROBLEMS = 20;

export interface Config {
  /** Folder for the sidecars, one SQLite file per session. */
  sidecarDir?: string;
  /** Tokens that the summaries in one checkpoint should take together. */
  summaryTokens?: number;
  /** Share of the way to a compaction after which old messages are summarized ahead. */
  prepareAt?: number;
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
    .description(
      "Tokens that the summaries in one checkpoint should take together. At most it is four times as many.",
    ),
  prepareAt: z
    .number()
    .min(0)
    .max(1)
    .default(DEFAULT_SWAP_RATIO)
    .description(
      "How full a conversation has to be, as a share of the way to a compaction, before old messages are summarized ahead. At 1 nothing is summarized ahead.",
    ),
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

function optionsOf(config: Config): PrepareOptions {
  const { prepareAt = DEFAULT_SWAP_RATIO } = config;
  // The schema lets it through, and every comparison with it would be false.
  if (Number.isNaN(prepareAt)) throw new Error(`${name}: prepareAt has to be a number`);
  const { summarizer, summarizerTokensPerCall, summarizerTokensPerPass, mechanicalTools } = config;
  return {
    summaryTokens: config.summaryTokens ?? DEFAULT_SUMMARY_TOKENS,
    prepareAt,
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
  const problems: Array<{ text: string; sessionId: string | undefined }> = [];
  const warn = (text: string, sessionId?: string): void => {
    problems.push({ text, sessionId });
    if (problems.length > KEPT_PROBLEMS) problems.shift();
    ctx.logger.warn(text);
    // After its start the harness shows its log to nobody. This reaches the terminal.
    console.error(`${name}: ${text}`);
  };
  // Kept from the start: while the harness ends, its services go before the last messages
  // are written.
  let files: SessionFiles | undefined;
  ctx.inject(["sessionPersistence"], ({ sessionPersistence }) => {
    files = {
      id: sessionPersistence.persistenceId,
      has: async (id) => (await sessionPersistence.stat(id as Session["id"])) !== undefined,
      logOf: async (id) => (await sessionPersistence.stat(id as Session["id"]))?.location?.path,
    };
  });
  const isOpen = (session: Session): boolean => ctx.sessions.get(session.id) === session;
  const mirror = new Mirror({
    dir,
    // A session that the store has let go of was written before.
    flush: async (session) => {
      if (isOpen(session)) await ctx.sessions.flush(session);
    },
    isOpen,
    sessions: () => files,
    warn,
  });
  const shared = {
    ctx,
    mirror,
    options: optionsOf(config),
    warn,
    record: (row: Record<string, unknown>) => appendMetricRow(dir, row),
  };
  const preparer = new Preparer(shared);
  ctx.effect(
    () => async () => {
      await preparer.stop();
      await mirror.close();
    },
    "deepseek-lossless.stores",
  );
  ctx.on("session/created", (session) => mirror.read(session), { global: true });
  ctx.on(
    "session/event",
    (session, event) => {
      mirror.read(session);
      preparer.look(session, event);
    },
    { global: true },
  );
  ctx.on(
    "session/disposed",
    // What is being summarized is paid for, and helps when the session is opened again.
    (session) => void preparer.settled(session.id).then(() => mirror.release(session)),
    { global: true },
  );
  ctx.on(
    "workspace/session-deleted",
    async ({ sessionIds }) => {
      for (const id of sessionIds) {
        await preparer.stop(id);
        await mirror.forget(id);
      }
    },
    { global: true },
  );
  const hold = (id: string): (() => void) => preparer.hold(id);
  ctx.on("llm/stream", checkpoints({ ...shared, hold }), { global: true });
  // A profile can do without one of these.
  ctx.inject(["tools"], (scope) => registerTools(scope, shared));
  ctx.inject(["commands"], (scope) =>
    registerCommand(scope, {
      dir,
      mirror,
      problems: (id) =>
        problems.flatMap(({ text, sessionId = id }) => (sessionId === id ? [text] : [])),
      sessions: () => files,
    }),
  );
  // Mounted while the harness runs: the sessions that are open already.
  for (const session of ctx.sessions.list()) mirror.read(session);
}
