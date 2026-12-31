/** One lossless pass over a span the sidecar already holds. How a pass runs is the
 * core's; this module brings the calls to OpenCode's models. */

import {
  runPass,
  type AlignedEntry,
  type CompactionOutcome,
  type LcmStore,
  type PassOptions,
} from "lossless-core";

import type { ModelRef, OpencodeContext } from "./host.ts";
import { opencodeModelHost, summarizerCatalogue } from "./model-host.ts";

export interface PassDeps {
  /** The sidecar that holds this session's history. */
  readonly store: (sessionID: string) => LcmStore;
  /** The host context every summarizer call goes through. */
  readonly ctx: OpencodeContext;
  /** The session model, the chain's `auto` entry. */
  readonly model: ModelRef;
  /** Diagnostic sink. Optional so a pass unit test can run without a metrics
   * directory; production passes `appendMetricRow`. */
  readonly record?: (row: Record<string, unknown>) => void;
}

export async function runLosslessPass(
  deps: PassDeps,
  sessionID: string,
  entries: readonly AlignedEntry[],
  opts: PassOptions = {},
): Promise<CompactionOutcome> {
  opts.signal?.throwIfAborted();
  const catalogue = await summarizerCatalogue(deps.ctx, opts.summarizer ?? {});
  return runPass(
    {
      store: () => deps.store(sessionID),
      host: opencodeModelHost(deps.ctx, deps.model, catalogue),
      session: sessionID,
      ...(deps.record === undefined ? {} : { record: deps.record }),
    },
    entries,
    // The host drops the messages for the text, and can summarize by itself.
    { refuseCuts: true, ...opts },
  );
}
