/**
 * Where everything on the desk lies, for each scene. Every line exists once on each side
 * and only moves, so the server can draw any moment and the browser goes from one to the
 * next. All sizes are in rem.
 */
import { scenes } from "../../_home/scenes.ts";
import type { Line, Scene } from "../../_home/scenes.ts";

export type Side = "left" | "right";

/** Top, height, and whether it can be seen. */
export type Place = readonly [top: number, height: number, isShown: 0 | 1];

/** A band between the two sides: what lies on the right comes from there on the left. */
export interface Band {
  key: string;
  path: string;
  is: "kept" | "summary";
}

export const ROOM = 24.75;
export const GAP_WIDTH = 5;
const TOP = 0.5;
const HEIGHTS = {
  user: 1.08,
  agent: 1.08,
  read: 0.76,
  log: 0.92,
  note: 13.5,
  summary: 2.9,
} as const;

const heightOf = ({ isPart, role, text }: Line): number => {
  if (role !== "summary") return HEIGHTS[role];
  if (isPart) return 1.45;
  return text.length < 80 ? 1.6 : HEIGHTS.summary;
};

function stack(lines: readonly Line[]): Map<string, Place> {
  const places = new Map<string, Place>();
  let top = TOP;
  for (const line of lines) {
    const height = heightOf(line);
    places.set(line.key, [top, height, 1]);
    top +=
      height + (line.role === "summary" || line.role === "note" ? 0.3 : 0.08);
  }
  return places;
}

/** Every line that a side ever has, in the order of the session. */
export function allOf(side: Side): Line[] {
  const all = new Map<string, Line>();
  for (const { model, session } of scenes) {
    for (const line of side === "left" ? session : model) {
      if (!all.has(line.key)) all.set(line.key, line);
    }
  }
  return [...all.values()];
}

const left = allOf("left");
const right = allOf("right");

/** Lines that a scene hasn't lie where they went to, or came from, without a height. */
export function placesOf(scene: Scene): Record<Side, Record<string, Place>> {
  const session = stack(scene.session);
  const model = stack(scene.model);
  const whereWent = ({ covers = [], key }: Line): number => {
    const holder = scene.model.find((line) => line.covers?.includes(key));
    const at = holder ?? scene.model.find((line) => covers.includes(line.key));
    return at
      ? model.get(at.key)![0] + 0.4
      : ([...model.values()].at(-1)?.[0] ?? TOP) + 1.2;
  };
  const hiddenLeft = ([...session.values()].at(-1)?.[0] ?? TOP) + 1.2;
  const round = ([top, height, isShown]: Place): Place => [
    Math.round(top * 100) / 100,
    Math.round(height * 100) / 100,
    isShown,
  ];
  return {
    left: Object.fromEntries(
      left.map(({ key }) => [
        key,
        round(session.get(key) ?? [hiddenLeft, 0, 0]),
      ]),
    ),
    right: Object.fromEntries(
      right.map((line) => [
        line.key,
        round(model.get(line.key) ?? [whereWent(line), 0, 0]),
      ]),
    ),
  };
}

type Span = readonly [top: number, bottom: number];

const bandPath = ([a, b]: Span, [c, d]: Span): string => {
  const half = GAP_WIDTH / 2;
  const at = (value: number): string => value.toFixed(2);
  return `M0 ${at(a)}C${half} ${at(a)} ${half} ${at(c)} ${GAP_WIDTH} ${at(c)}V${at(d)}C${half} ${at(d)} ${half} ${at(b)} 0 ${at(b)}Z`;
};

const spanOf = (
  places: Record<string, Place>,
  keys: readonly string[],
): Span | undefined => {
  const shown = keys.flatMap((key) => (places[key]?.[2] ? [places[key]] : []));
  const [first] = shown;
  const last = shown.at(-1);
  return first && last ? [first[0], last[0] + last[1]] : undefined;
};

/** One band for each summary, and one for the lines that are on both sides. */
export function bandsOf(scene: Scene, places = placesOf(scene)): Band[] {
  const bands: Band[] = [];
  const parts = scene.model.filter(({ isPart }) => isPart);
  for (const { covers, key } of parts.length > 0 ? parts : scene.model) {
    const from = covers && spanOf(places.left, covers);
    const to = spanOf(places.right, [key]);
    if (from && to)
      bands.push({ key, path: bandPath(from, to), is: "summary" });
  }
  const both = scene.model.flatMap(({ covers, key }) => (covers ? [] : [key]));
  const from = spanOf(places.left, both);
  const to = spanOf(places.right, both);
  if (from && to)
    bands.push({ key: "kept", path: bandPath(from, to), is: "kept" });
  return bands;
}

/** The light from the summary, or from the question, to the one line that has the words. */
export function threadOf(scene: Scene, line: string, from?: string): string {
  const { left: there, right: here } = placesOf(scene);
  const middle = ([top, height]: Place): number => top + height / 2;
  const end = middle(there[line]!);
  const start = from ? middle(here[from]!) : end;
  const half = GAP_WIDTH / 2;
  return `M0 ${end.toFixed(2)}C${half} ${end.toFixed(2)} ${half} ${start.toFixed(2)} ${GAP_WIDTH} ${start.toFixed(2)}`;
}
