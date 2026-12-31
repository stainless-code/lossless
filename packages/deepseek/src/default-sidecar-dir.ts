import { homedir } from "node:os";
import { join, resolve } from "node:path";

/** Where the sidecars live when no folder is configured: beside the harness's own
 * data. `DSH_HOME` is read as the harness reads it (`dsh-util-home-paths`): blank
 * counts as unset, a leading `~` is the home folder, a relative path is resolved. */
export function defaultSidecarDir(env: NodeJS.ProcessEnv = process.env): string {
  const configured = env["DSH_HOME"];
  const isSet = configured !== undefined && configured.trim().length > 0;
  return join(expandPath(isSet ? configured : "~/.dsh"), "lossless");
}

/** An absolute path for a folder that a person has written down. */
export function expandPath(path: string): string {
  if (path === "~") return homedir();
  if (/^~[/\\]/.test(path)) return join(homedir(), path.slice(2));
  return resolve(path);
}
