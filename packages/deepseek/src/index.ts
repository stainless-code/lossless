import type { Context } from "@deepseek-ai/cordis";
import type {} from "@deepseek-ai/dsh-session";
import z from "@deepseek-ai/schemastery";

import { defaultSidecarDir, expandPath } from "./default-sidecar-dir.ts";
import { Mirror } from "./mirror.ts";

export const name = "deepseek-lossless";

export const inject = ["sessions"];

export interface Config {
  /** Folder for the sidecars, one SQLite file per session. */
  sidecarDir?: string;
}

export const Config: z<Config> = z.object({
  sidecarDir: z
    .string()
    .description(
      "Folder for the stored messages, one SQLite file per session. Default: `lossless` in the harness home (`~/.dsh/lossless`).",
    ),
});

/** Mount Lossless on a profile. One mount serves every session of the process: the
 * hooks are global, so the presets of the Web profile need no change. */
export function apply(ctx: Context, config: Config): void {
  const dir =
    config.sidecarDir === undefined || config.sidecarDir.trim().length === 0
      ? defaultSidecarDir()
      : expandPath(config.sidecarDir);
  const mirror = new Mirror({ dir, warn: (text) => ctx.logger.warn(text) });
  ctx.effect(() => () => mirror.close(), "deepseek-lossless.mirror");
  ctx.on("session/created", (session) => mirror.read(session), { global: true });
  ctx.on("session/event", (session) => mirror.read(session), { global: true });
  ctx.on("session/disposed", (session) => void mirror.release(session), { global: true });
  // Mounted while the harness runs: the sessions that are open already.
  for (const session of ctx.sessions.list()) mirror.read(session);
}
