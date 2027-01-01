/** What each part of the story shows, from where, and how large on this screen. */
import type { SceneId } from "../_home/scenes.ts";
import { fitView, project, SIGN_CORNERS } from "./view.ts";
import type { Box, Part, View } from "./view.ts";

interface Chapter extends Part {
  shows: SceneId | "open";
  /** The text has no plate there, so nothing may lie behind it. */
  isOpen?: boolean;
  /** On a small screen, another part of the rail. */
  small?: Pick<Part, "from" | "to" | "hasFloor">;
}

/** Where the cases stand: all that are closed, and all of both kinds. */
const OLD = { from: -17.6, to: -1 } as const;
const ROW = { from: -17.6, to: 14 } as const;
const AISLE = { from: -27.6, to: -11 } as const;

/** For each `data-chapter`. */
export const CHAPTERS: Record<string, Chapter> = {
  start: {
    shows: "replaced",
    isOpen: true,
    yaw: -0.62,
    lift: 0.34,
    // The rest runs out of the picture, so this part is large.
    from: ROW.from,
    to: 3,
    hasFloor: true,
    small: { ...ROW, hasFloor: false },
  },
  1886: {
    shows: "fills",
    yaw: -0.95,
    lift: 0.26,
    from: 1,
    to: 34,
    hasSign: true,
  },
  1887: {
    shows: "fills",
    yaw: 0.52,
    lift: 0.12,
    from: 1,
    to: 34,
    hasSign: true,
  },
  1890: { shows: "replaced", yaw: 0.34, lift: 0.62, ...ROW },
  burial: { shows: "replaced", yaw: -0.92, lift: 0.2, ...OLD },
  card: { shows: "open", yaw: -0.2, lift: 0.16, ...AISLE },
  rail: {
    shows: "replaced",
    yaw: -0.24,
    lift: 0.4,
    from: OLD.from,
    to: 34,
    hasSign: true,
  },
  aisle: { shows: "ask", yaw: -0.3, lift: 0.2, ...AISLE },
  end: {
    shows: "ask",
    isOpen: true,
    yaw: -0.5,
    lift: 0.34,
    from: AISLE.from,
    to: 14,
    hasFloor: true,
    small: { from: AISLE.from, to: -1, hasFloor: false },
  },
};

/** Up to here, the text is below the press and not beside it. As in `Story.astro`. */
export const SMALL = 1152;
/** Sizes of `Story.astro`, in pixels. */
const HEADER = 64;
const REM = 16;
const gutterAt = (width: number): number => (width >= 768 ? 40 : 16);

/** The marks of the chapters. */
export function marksAt(width: number, height: number): Box {
  const count = Object.keys(CHAPTERS).length;
  if (width <= SMALL) {
    const wide = count * 1.875 * REM + 12;
    return {
      left: (width - wide) / 2,
      top: 4.25 * REM,
      width: wide,
      height: 1.75 * REM,
    };
  }
  const high = count * 1.75 * REM + 16;
  return {
    left: width - gutterAt(width) / 2 - 2.25 * REM,
    top: (height - high) / 2,
    width: 2.25 * REM,
    height: high,
  };
}

/** What text and marks leave free. */
export function roomAt(name: string, width: number, height: number): Box {
  const marks = marksAt(width, height);
  if (width <= SMALL) {
    const top = marks.top + marks.height + 12;
    return { left: 8, top, width: width - 16, height: height * 0.58 - top };
  }
  const edge = Math.max(gutterAt(width), (width - 85 * REM) / 2);
  const text = (CHAPTERS[name]!.isOpen ? 34 : 27) * REM;
  const left = edge + text + 2 * REM;
  const top = HEADER + 24;
  return {
    left,
    top,
    width: marks.left - 16 - left,
    height: height - 32 - top,
  };
}

/** Whether the marks lie on the sign, as seen from there. */
export function isSignHidden(
  view: View,
  width: number,
  height: number,
): boolean {
  const marks = marksAt(width, height);
  const corners = SIGN_CORNERS.map((corner) =>
    project(corner, view, { width, height }),
  );
  const xs = corners.map(([left]) => left);
  const ys = corners.map(([, top]) => top);
  return (
    Math.max(...xs) > marks.left - 4 &&
    Math.min(...xs) < marks.left + marks.width + 4 &&
    Math.max(...ys) > marks.top &&
    Math.min(...ys) < marks.top + marks.height
  );
}

export function chapterView(name: string, width: number, height: number): View {
  const chapter = CHAPTERS[name]!;
  const part = { ...chapter, ...(width <= SMALL && chapter.small) };
  const room = roomAt(name, width, height);
  const size = { width, height };
  const view = fitView(part, room, size);
  if (!isSignHidden(view, width, height)) return view;
  // Then the sign is in the picture, too.
  return fitView({ ...part, hasSign: true }, room, size);
}
