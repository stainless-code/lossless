/** The file stem for a session id, and back. The harness takes any text as an id and
 * writes its own folders this way (`encodeSegment` in `dsh-session-persistence-jsonl`):
 * two ids never share a name, and none leaves the folder. */

export function stemOf(sessionId: string): string {
  const stem = sessionId.replace(
    /[^A-Za-z0-9._-]/g,
    (unit) => `~${unit.charCodeAt(0).toString(16).toUpperCase().padStart(4, "0")}`,
  );
  // Also `.x`: the harness does without it, but such a file would be hidden.
  return stem.startsWith(".") ? `~002E${stem.slice(1)}` : stem;
}

export function sessionIdOf(stem: string): string {
  return stem.replace(/~([0-9A-F]{4})/g, (_, code: string) =>
    String.fromCharCode(Number.parseInt(code, 16)),
  );
}
