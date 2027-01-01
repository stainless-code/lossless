/** From where the press is seen, and where a point of it lands on the page. */
import type { SceneId } from "../_home/scenes.ts";
import { CASE, LINE, SCALE } from "./row.ts";

export type Point = readonly [x: number, y: number, z: number];

export interface View {
  /** What is in the middle. */
  at: Point;
  /** Around it and above it, in radians. */
  yaw: number;
  lift: number;
  /** How many units fit into the height of the picture, at that point. */
  height: number;
  /** Where that point is in the picture, from 0 to 1. */
  x: number;
  y: number;
}

/** From the eye to the point. Large, so that the lines stay calm. */
export const DISTANCE = 66;

/** Rounded up to where the words stand below the picture. See `Stage.astro`. */
export const NARROW = 1232;

const WIDE: View = {
  at: [-2, 5.4, 0],
  yaw: -0.5,
  lift: 0.32,
  height: 35,
  x: 0.565,
  y: 0.41,
};
const wide: Record<SceneId, View> = {
  fills: WIDE,
  replaced: WIDE,
  ask: WIDE,
  higher: WIDE,
  earlier: WIDE,
  large: WIDE,
};

const SMALL: View = { ...WIDE, x: 0.5, y: 0.52 };
const small: Record<SceneId, View> = {
  fills: { ...SMALL, at: [17, 5, 0], height: 34 },
  replaced: { ...SMALL, at: [-4, 5.4, 0], height: 27 },
  ask: { ...SMALL, at: [-13, 5.8, 0], height: 21 },
  higher: { ...SMALL, at: [-13, 7.4, 0], height: 20 },
  earlier: { ...SMALL, at: [-13, 6.6, 0], height: 22 },
  large: { ...SMALL, at: [6.5, 5.8, 0], height: 21 },
};
export const viewOf = (scene: SceneId, width: number): View =>
  (width > NARROW ? wide : small)[scene];

/** The eye, for a camera that looks at `view.at`. */
export const eyeOf = ({ at: [x, y, z], lift, yaw }: View): Point => [
  x + DISTANCE * Math.cos(lift) * Math.sin(yaw),
  y + DISTANCE * Math.sin(lift),
  z + DISTANCE * Math.cos(lift) * Math.cos(yaw),
];

/** In CSS pixels, from the top left of a picture of this size. */
export function project(
  [px, py, pz]: Point,
  view: View,
  size: { width: number; height: number },
): [x: number, y: number] {
  const [ax, ay, az] = view.at;
  const [dx, dy, dz] = [px - ax, py - ay, pz - az];
  const [cy, sy, cl, sl] = [
    Math.cos(view.yaw),
    Math.sin(view.yaw),
    Math.cos(view.lift),
    Math.sin(view.lift),
  ];
  const toEye = dx * sy + dz * cy;
  const across = dx * cy - dz * sy;
  const near = toEye * cl + dy * sl;
  const up = dy * cl - toEye * sl;
  const unit = ((size.height / view.height) * DISTANCE) / (DISTANCE - near);
  return [
    size.width * view.x + across * unit,
    size.height * view.y - up * unit,
  ];
}

export const mix = (from: number, to: number, share: number): number =>
  from + (to - from) * share;

export const between = (a: View, b: View, share: number): View => ({
  at: [0, 1, 2].map((axis) =>
    mix(a.at[axis]!, b.at[axis]!, share),
  ) as unknown as Point,
  yaw: mix(a.yaw, b.yaw, share),
  lift: mix(a.lift, b.lift, share),
  // By factor, so that a zoom has the same speed all the way.
  height: a.height * (b.height / a.height) ** share,
  x: mix(a.x, b.x, share),
  y: mix(a.y, b.y, share),
});

/** The plate that says 70%, and how deep the floor is. */
export const FLOOR_DEPTH = CASE.depth + 6;
export const SIGN = {
  at: [SCALE * LINE, 5.2, CASE.depth / 2 + 1.5] as Point,
  width: 4.4,
  height: 2.2,
};
