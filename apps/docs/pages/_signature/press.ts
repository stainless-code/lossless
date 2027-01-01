/**
 * The sliding press in steel: cases on rails, a plate for each summary, and one aisle.
 * It only draws. How it stands comes from `row.ts`, from where it is seen from `view.ts`.
 */
import {
  BoxGeometry,
  BufferGeometry,
  Color,
  CylinderGeometry,
  DirectionalLight,
  Group,
  InstancedMesh,
  Material,
  Mesh,
  MeshBasicMaterial,
  MeshStandardMaterial,
  NeutralToneMapping,
  Object3D,
  PerspectiveCamera,
  Plane,
  PlaneGeometry,
  PointLight,
  Scene,
  ShadowMaterial,
  TorusGeometry,
  Vector3,
  VSMShadowMap,
  WebGLRenderer,
} from "three";
import { RoundedBoxGeometry } from "three/examples/jsm/geometries/RoundedBoxGeometry.js";

import { answerPath, bodyPath } from "../../components/brand/drawings.ts";
import { recording } from "../_home/scenes.ts";
import { createSpring } from "./motion.ts";
import type { Spring } from "./motion.ts";
import { engrave, fitFont, VIOLET, wrap } from "./paint.ts";
import type { Fonts, Pen } from "./paint.ts";
import {
  AISLE,
  AWAY,
  blocks,
  CASE,
  cases,
  FLOOR,
  LINE,
  LOG,
  messages,
  SCALE,
} from "./row.ts";
import type { Row } from "./row.ts";
import { createSheet } from "./sheet.ts";
import type { Sheet } from "./sheet.ts";
import {
  createPlate,
  createRandom,
  createSteel,
  createStudio,
} from "./steel.ts";
import { DISTANCE, eyeOf, FLOOR_DEPTH, project, SIGN } from "./view.ts";
import type { Point, View } from "./view.ts";

export interface Pose {
  row: Row;
  /** What stands in the open aisle. Without it, it is closed. */
  paint?: (pen: Pen) => void;
  /** Above the first block, or above all of them. */
  header?: { number?: number; text: string };
  /** The smaller summaries that the first one was made of. */
  hasParts?: boolean;
  /** One file that is far too long. */
  hasLog?: boolean;
  /** The summary that leads to what is open. */
  lit?: number;
}

export interface Rect {
  left: number;
  top: number;
  width: number;
  height: number;
}

export interface Press {
  /** Goes there. With `isCalm`, it is there at once. */
  show(pose: Pose, isCalm: boolean): void;
  /** All cases roll away, and come in again one after the other. */
  empty(): void;
  /** Gets it ready to be drawn, while the page goes on. */
  prepare(): Promise<unknown>;
  /** Moves for so many seconds, and says whether it goes on. */
  step(seconds: number): boolean;
  draw(view: View, isDark: boolean): void;
  resize(width: number, height: number, ratio: number): void;
  /** Where the plate of a summary is on the page. */
  plateAt(index: number, view: View): Rect;
  signAt(view: View): Rect;
  /** The glass in the aisle, and its size. */
  glass: readonly [width: number, height: number];
  dispose(): void;
}

const { depth: DEPTH, height: HEIGHT } = CASE;
const FRONT = DEPTH / 2;
/** The middle of a plate on the front, and how high it is. */
const PLATE_Y = HEIGHT / 2 + 0.75;
const PLATE_HEIGHT = HEIGHT - 0.5;
const PLATE_Z = FRONT + 0.34;
const GROUND = -2.3;
const SHELVES = [1.15, 3.85, 6.55, 9.25] as const;
const SHELF_ROOM = 2.35;
const GLASS = [AISLE - 2, 8.6] as const;
const TONES = ["#f4f1e9", "#e8e4d9", "#dcd7ca", "#efece4", "#cfc9ba"] as const;
const NUMBER = "#4b2abf";

/**
 * Without a graphics chip, each picture would block the page for a long time. Not every
 * browser says so when it is asked for a context.
 */
function isSlow(context: WebGL2RenderingContext): boolean {
  const info = context.getExtension("WEBGL_debug_renderer_info");
  const name: unknown =
    info && context.getParameter(info.UNMASKED_RENDERER_WEBGL);
  return /swiftshader|llvmpipe|software|basic render/iu.test(String(name));
}

/** Lets the page do something else in between. */
const pause = (): Promise<void> =>
  new Promise((resolve) => {
    setTimeout(resolve);
  });

export async function createPress(
  canvas: HTMLCanvasElement,
  fonts: Fonts,
): Promise<Press | undefined> {
  const context = canvas.getContext("webgl2", {
    alpha: true,
    antialias: true,
    failIfMajorPerformanceCaveat: true,
    powerPreference: "low-power",
  });
  if (!context || isSlow(context)) return undefined;
  const renderer = new WebGLRenderer({ canvas, context });
  renderer.shadowMap.enabled = true;
  renderer.shadowMap.type = VSMShadowMap;
  renderer.toneMapping = NeutralToneMapping;

  const scene = new Scene();
  const studio = createStudio(renderer);
  scene.environment = studio;
  await pause();
  const camera = new PerspectiveCamera(40, 1, 1, 400);
  const steel = createSteel();
  const sheets: Sheet[] = [];
  const size = { width: 1, height: 1 };

  const add = <T extends Object3D>(
    to: Object3D,
    object: T,
    x = 0,
    y = 0,
    z = 0,
  ): T => {
    object.position.set(x, y, z);
    to.add(object);
    return object;
  };
  const solid = (
    geometry: BufferGeometry,
    material: Material,
  ): Mesh<BufferGeometry, Material> => {
    const mesh = new Mesh(geometry, material);
    mesh.castShadow = mesh.receiveShadow = true;
    return mesh;
  };
  /** Something written, a little above what carries it. */
  const label = (
    width: number,
    height: number,
    draw?: (pen: Pen) => void,
    detail?: number,
  ) => {
    const sheet = createSheet(width, height, detail);
    sheets.push(sheet);
    if (draw) sheet.paint(draw);
    const mesh = new Mesh(
      new PlaneGeometry(width, height),
      new MeshStandardMaterial({
        map: sheet.texture,
        metalness: 0.2,
        polygonOffset: true,
        polygonOffsetFactor: -2,
        roughness: 0.7,
        transparent: true,
      }),
    );
    mesh.receiveShadow = true;
    return { mesh, paint: sheet.paint };
  };
  const lamp = (intensity: number) =>
    new MeshStandardMaterial({
      color: VIOLET,
      emissive: "#7a4dff",
      emissiveIntensity: intensity,
      roughness: 0.3,
    });

  // The light, and the shadow on the paper of the page.
  const sun = new DirectionalLight("#ffffff", 1.5);
  sun.castShadow = true;
  sun.shadow.mapSize.set(2048, 2048);
  sun.shadow.radius = 6;
  sun.shadow.blurSamples = 14;
  sun.shadow.bias = -0.0006;
  sun.shadow.normalBias = 0.03;
  Object.assign(sun.shadow.camera, {
    left: -46,
    right: 46,
    top: 26,
    bottom: -26,
    near: 1,
    far: 120,
  });
  const middle = (FLOOR.left + FLOOR.right) / 2;
  const length = FLOOR.right - FLOOR.left;
  sun.position.set(middle - 16, 40, 22);
  sun.target.position.set(middle, 0, 0);
  scene.add(sun, sun.target);
  const ground = solid(
    new PlaneGeometry(260, 260),
    new ShadowMaterial({ opacity: 0.1 }),
  );
  ground.castShadow = false;
  ground.rotation.x = -Math.PI / 2;
  add(scene, ground, 0, GROUND - 0.01);
  {
    const around = 15;
    const [width, height] = [length - 2, FLOOR_DEPTH - 2];
    const shade = createSheet(width + 2 * around, height + 2 * around, 8);
    sheets.push(shade);
    shade.paint((pen) => {
      for (const [blur, strength, by] of [
        [40, 0.55, 1.5],
        [10, 0.5, 0],
      ] as const) {
        pen.filter = `blur(${blur}px)`;
        pen.fillStyle = `rgb(0 0 0 / ${strength})`;
        pen.fillRect(around + by, around + by, width, height);
      }
    });
    const shadow = new Mesh(
      new PlaneGeometry(width + 2 * around, height + 2 * around),
      new MeshBasicMaterial({
        depthWrite: false,
        map: shade.texture,
        transparent: true,
      }),
    );
    shadow.rotation.x = -Math.PI / 2;
    shadow.renderOrder = -1;
    add(scene, shadow, middle, GROUND);
  }

  await pause();

  // The floor with its rails.
  const floor = solid(
    createPlate(length, FLOOR_DEPTH, 1.5, 1.4, 0.18),
    steel.metal({ color: "#d9d7d1", over: 15, roughness: 0.5 }),
  );
  floor.rotation.x = -Math.PI / 2;
  add(scene, floor, middle, -0.75);
  add(
    scene,
    solid(
      new RoundedBoxGeometry(length - 2, 0.8, FLOOR_DEPTH - 2.5, 3, 0.2),
      steel.black(),
    ),
    middle,
    -1.9,
  );
  const bedMetal = steel.black({ color: "#1d1d1c" });
  const railMetal = steel.metal({ color: "#f4f2ed", over: 4, roughness: 0.16 });
  for (const z of [-4.3, 4.3]) {
    const bed = new RoundedBoxGeometry(length - 2.4, 0.1, 1.3, 2, 0.04);
    const rail = new RoundedBoxGeometry(length - 2.4, 0.34, 0.42, 3, 0.1);
    add(scene, solid(bed, bedMetal), middle, 0.04, z);
    add(scene, solid(rail, railMetal), middle, 0.17, z);
  }
  const edge = FLOOR_DEPTH / 2 + 0.012;
  add(
    scene,
    label(8, 1.5, (pen) => {
      pen.save();
      pen.translate(0.05, 0.28);
      pen.scale(0.0255, 0.0255);
      pen.translate(-4, -4);
      pen.fillStyle = "#161615";
      pen.fill(new Path2D(bodyPath("lossless")));
      pen.fillStyle = "#6a45e6";
      pen.fill(new Path2D(answerPath("lossless")));
      pen.restore();
      pen.font = `800 1.15px ${fonts.body}`;
      engrave(pen, "Lossless", 1.4, 1.18);
    }).mesh,
    FLOOR.left + 6,
    -0.76,
    edge,
  );
  add(
    scene,
    label(20, 1.5, (pen) => {
      pen.font = `700 0.92px ${fonts.body}`;
      engrave(pen, "The context of the model", 0, 1.06);
    }).mesh,
    10,
    -0.76,
    edge,
  );

  // The scale: how much of the context is full.
  const scaleZ = FLOOR_DEPTH / 2 - 1.15;
  add(
    scene,
    solid(
      new RoundedBoxGeometry(SCALE + 0.5, 0.1, 0.75, 2, 0.04),
      steel.black({ color: "#141413" }),
    ),
    SCALE / 2,
    0.03,
    scaleZ,
  );
  const ticks = label(
    SCALE + 0.2,
    0.6,
    (pen) => {
      pen.fillStyle = "#161615";
      for (let tick = 0; tick <= 50; tick++) {
        const isLong = tick % 5 === 0;
        pen.fillRect(
          0.05 + (tick / 50) * SCALE,
          0,
          isLong ? 0.1 : 0.05,
          isLong ? 0.55 : 0.3,
        );
      }
    },
    40,
  ).mesh;
  ticks.rotation.x = -Math.PI / 2;
  add(scene, ticks, SCALE / 2, 0.02, scaleZ + 0.72);
  const levelLight = lamp(1.1);
  const level = solid(new BoxGeometry(1, 0.16, 0.42), levelLight);
  add(scene, level, 0, 0.08, scaleZ);

  const lineLight = lamp(0.6);
  const [signX, signY, signZ] = SIGN.at;
  add(
    scene,
    solid(new BoxGeometry(0.24, 0.2, FLOOR_DEPTH - 2.2), lineLight),
    signX,
    0.3,
    -0.4,
  );
  add(
    scene,
    solid(
      new RoundedBoxGeometry(0.5, signY - 1, 0.5, 3, 0.12),
      steel.metal({ over: 5, roughness: 0.25 }),
    ),
    signX,
    (signY - 1) / 2,
    signZ,
  );
  add(
    scene,
    solid(createPlate(SIGN.width, SIGN.height, 0.4, 0.4), steel.violet()),
    signX,
    signY,
    signZ,
  );
  add(
    scene,
    label(5, 2, (pen) => {
      pen.textAlign = "center";
      pen.fillStyle = "#ffffff";
      pen.font = `800 1.12px ${fonts.body}`;
      pen.fillText(`${LINE * 100}% full`, 2.5, 1.4);
    }).mesh,
    signX,
    signY,
    signZ + 0.21,
  );

  await pause();

  // The cases. Beyond the end of the rails, nothing of them can be seen.
  const end = [new Plane(new Vector3(-1, 0, 0), FLOOR.right - 0.6)];
  renderer.localClippingEnabled = true;
  const clip = <T extends Material>(material: T): T => {
    material.clippingPlanes = end;
    material.clipShadows = true;
    return material;
  };
  const shell = clip(steel.metal({ over: 7 }));
  const face = clip(
    steel.metal({
      color: "#f6f4ee",
      metalness: 0.55,
      over: 7,
      roughness: 0.55,
    }),
  );
  const shelf = clip(
    steel.metal({ color: "#c9c7c1", over: 5, roughness: 0.5 }),
  );
  const inside = clip(steel.black({ color: "#1f1f1e", roughness: 0.8 }));
  const wheelMetal = clip(steel.metal({ over: 1, roughness: 0.2 }));
  const paper = clip(new MeshStandardMaterial({ roughness: 0.88 }));
  const random = createRandom(77);
  const tones = TONES.map((tone) => new Color(tone));
  const violetPaper = new Color("#8a68f6");
  const sheetOfPaper = new BoxGeometry(1, 1, 1);

  /** An empty case, as wide as that. */
  const createCase = (width: number): Group => {
    const group = new Group();
    const endPlate = createPlate(width, HEIGHT, 0.34, 0.24);
    add(group, solid(endPlate, face), 0, PLATE_Y, FRONT);
    add(group, solid(endPlate, shell), 0, PLATE_Y, -FRONT);
    add(
      group,
      solid(new RoundedBoxGeometry(width, 0.34, DEPTH, 2, 0.08), shell),
      0,
      HEIGHT + 0.62,
    );
    add(
      group,
      solid(new BoxGeometry(0.1, HEIGHT - 1, DEPTH - 0.4), inside),
      0,
      HEIGHT / 2 + 0.7,
    );
    add(
      group,
      solid(
        new RoundedBoxGeometry(width - 0.1, 0.8, DEPTH - 0.5, 2, 0.1),
        inside,
      ),
      0,
      0.82,
    );
    const board = new BoxGeometry(width - 0.08, 0.14, DEPTH - 0.3);
    for (const y of SHELVES) add(group, solid(board, shelf), 0, y);
    const wheel = new CylinderGeometry(0.42, 0.42, width - 0.4, 24);
    for (const z of [-4.3, 4.3])
      add(group, solid(wheel, wheelMetal), 0, 0.5, z).rotation.z = Math.PI / 2;
    return group;
  };
  /** Paper on both sides of the shelves. */
  const fill = (
    group: Group,
    width: number,
    count: number,
    shelves: readonly number[],
    marked: (index: number) => boolean,
  ): void => {
    const all = new InstancedMesh(
      sheetOfPaper,
      paper,
      shelves.length * count * 2,
    );
    all.castShadow = all.receiveShadow = true;
    const one = new Object3D();
    const thick = (DEPTH - 0.9) / count;
    const half = width / 2 - 0.08;
    let index = 0;
    for (const y of shelves) {
      for (const side of [-1, 1]) {
        for (let at = 0; at < count; at++) {
          const high = SHELF_ROOM * (0.72 + random() * 0.2);
          const wide = half * (0.97 - random() * 0.14);
          one.position.set(
            side * (wide / 2 + 0.06),
            y + 0.07 + high / 2,
            -FRONT + 0.5 + thick * (at + 0.5),
          );
          one.scale.set(wide, high, thick * 0.86);
          one.rotation.x = random() < 0.06 ? 0.08 : 0;
          one.updateMatrix();
          all.setMatrixAt(index, one.matrix);
          all.setColorAt(
            index++,
            marked(at) ? violetPaper : tones[Math.floor(random() * 5)]!,
          );
        }
      }
    }
    group.add(all);
  };

  const held = cases.map(({ messages: list, width }) => {
    const group = createCase(width);
    list.forEach((message, order) => {
      const { role } = messages.get(message)!;
      const shelves = SHELVES.filter((_, at) => at % list.length === order);
      fill(
        group,
        width,
        role === "read" ? 19 : 12,
        shelves,
        (at) => role === "user" && at % 4 === 1,
      );
    });
    const said =
      list
        .map((key) => messages.get(key)!)
        .find((row) => row.role !== "read") ?? messages.get(list[0]!)!;
    const name = label(HEIGHT - 1.6, width - 0.3, (pen) => {
      const family = said.role === "read" ? fonts.mono : fonts.body;
      const room = { width: HEIGHT - 2, lines: 1, largest: 0.84 };
      fitFont(pen, said.text, room, (em) => `700 ${em}px ${family}`);
      pen.textBaseline = "middle";
      engrave(
        pen,
        said.text,
        0.15,
        (width - 0.3) / 2 + 0.03,
        said.role === "user" ? "#4526ad" : "#1b1b1a",
      );
    }).mesh;
    clip(name.material);
    name.rotation.z = Math.PI / 2;
    add(group, name, 0, PLATE_Y + 0.1, FRONT + 0.176);
    group.visible = false;
    scene.add(group);
    return { group, name, x: createSpring(AWAY, 34) };
  });

  await pause();

  // In front of a closed block: two halves, so that it can open in the middle.
  const plateMetal = steel.metal({
    color: "#f6f4ee",
    metalness: 0.8,
    roughness: 0.5,
  });
  const violet = steel.violet();
  const bright = steel.metal({ color: "#f4f2ed", over: 1, roughness: 0.16 });
  const createWheel = (): Group => {
    const wheel = new Group();
    wheel.add(solid(new TorusGeometry(1.45, 0.17, 16, 56), bright));
    const hub = solid(new CylinderGeometry(0.46, 0.5, 0.7, 32), violet);
    hub.rotation.x = Math.PI / 2;
    wheel.add(hub);
    for (let index = 0; index < 3; index++) {
      const angle = (index / 3) * Math.PI * 2;
      const spoke = solid(new CylinderGeometry(0.13, 0.13, 1.5, 14), bright);
      spoke.rotation.z = angle;
      add(wheel, spoke, -Math.sin(angle) * 0.75, Math.cos(angle) * 0.75);
    }
    return wheel;
  };
  const fronts = blocks.map(({ cases: list, covers, summary, title }) => {
    const light = lamp(0.5);
    const isSingle = list.length === 1;
    const half = Math.ceil(list.length / 2);
    const widthOf = (part: readonly number[]): number =>
      part.reduce((sum, index) => sum + cases[index]!.width + 0.04, -0.02);
    const create = (width: number, draw: (pen: Pen) => void): Group => {
      const group = new Group();
      add(group, solid(createPlate(width, PLATE_HEIGHT, 0.3, 0.3), plateMetal));
      add(group, label(width, PLATE_HEIGHT, draw).mesh, 0, 0, 0.158);
      add(
        group,
        solid(new BoxGeometry(width - 0.45, 0.2, 0.1), light),
        0,
        PLATE_HEIGHT / 2 - 0.37,
        0.16,
      );
      group.visible = false;
      scene.add(group);
      return group;
    };
    const leftWidth = widthOf(list.slice(0, half));
    const left = create(leftWidth, (pen) => {
      if (isSingle) {
        pen.textAlign = "center";
        pen.font = `800 0.62px ${fonts.body}`;
        engrave(pen, String(summary), leftWidth / 2, 1.5, NUMBER);
        pen.save();
        pen.translate(leftWidth / 2 + 0.24, PLATE_HEIGHT - 0.6);
        pen.rotate(-Math.PI / 2);
        pen.textAlign = "left";
        pen.font = `700 0.62px ${fonts.body}`;
        engrave(pen, title, 0, 0);
        pen.restore();
        return;
      }
      pen.font = `600 0.66px ${fonts.body}`;
      engrave(pen, "Summary", 0.42, 1.5, "#4a4843");
      engrave(pen, "Messages", 0.42, 4.2, "#4a4843");
      engrave(pen, `${covers[0]} to ${covers.at(-1)}`, 0.42, 5, "#4a4843");
      pen.font = `800 2.1px ${fonts.body}`;
      engrave(pen, String(summary), 0.36, 3.3, NUMBER);
    });
    const rightWidth = widthOf(list.slice(half));
    const right = isSingle
      ? undefined
      : create(rightWidth, (pen) => {
          const room = { width: rightWidth - 0.85, lines: 5, largest: 0.9 };
          const em = fitFont(
            pen,
            title,
            room,
            (value) => `700 ${value}px ${fonts.body}`,
          );
          wrap(pen, title, room.width).forEach((line, index) =>
            engrave(pen, line, 0.34, 1.95 + index * em * 1.2),
          );
        });
    const wheel = isSingle ? undefined : createWheel();
    if (wheel) add(left, wheel, 0, -2.6, 0.6);
    return {
      left,
      right,
      wheel,
      light,
      leftWidth,
      rightWidth,
      x: [createSpring(0, 34), createSpring(0, 34)] as const,
      on: createSpring(0, 52),
      turn: createSpring(0, 16),
    };
  });

  await pause();

  // The glass in the open aisle.
  const words = new Group();
  const [glassWidth, glassHeight] = GLASS;
  words.add(
    solid(
      createPlate(glassWidth + 0.7, glassHeight + 0.7, 0.5, 0.5, 0.1),
      steel.metal({ color: "#e6e4de", over: 8, roughness: 0.4 }),
    ),
  );
  const glass = createSheet(glassWidth, glassHeight, 96);
  sheets.push(glass);
  add(
    words,
    new Mesh(
      new PlaneGeometry(glassWidth, glassHeight),
      new MeshStandardMaterial({
        emissive: "#ffffff",
        emissiveIntensity: 0.9,
        emissiveMap: glass.texture,
        color: "#000000",
        roughness: 0.3,
      }),
    ),
    0,
    0,
    0.262,
  );
  scene.add(words);
  const glow = new PointLight("#9a78ff", 0, 26, 1.5);
  scene.add(glow);
  const pulled = createSpring(0, 52);
  const aisle = createSpring(0, 34);

  // A plate above the cases, for what stands for more than one block.
  const HEADER = [7.72, 2.9] as const;
  const header = new Group();
  header.add(solid(createPlate(...HEADER, 0.5, 0.35), plateMetal));
  const headerLabel = label(...HEADER);
  add(header, headerLabel.mesh, 0, 0, 0.26);
  scene.add(header);
  const raised = createSpring(0, 52);

  const big = recording.summaries.find(({ parts }) => parts.length > 0)!;
  const PART = [3.72, 2.62] as const;
  const parts = big.parts.map((id, index) => {
    const { text } = recording.summaries.find((each) => each.id === id)!;
    const group = new Group();
    group.add(solid(createPlate(...PART, 0.34, 0.24), plateMetal));
    add(
      group,
      label(
        ...PART,
        (pen) => {
          pen.font = `800 0.74px ${fonts.body}`;
          engrave(pen, String(id), 0.26, 0.86, NUMBER);
          const room = { width: PART[0] - 0.5, lines: 3, largest: 0.46 };
          const em = fitFont(
            pen,
            text,
            room,
            (value) => `600 ${value}px ${fonts.body}`,
          );
          wrap(pen, text, room.width).forEach((line, at) =>
            engrave(pen, line, 0.28, 1.4 + at * em * 1.16),
          );
        },
        96,
      ).mesh,
      0,
      0,
      0.18,
    );
    scene.add(group);
    return { group, index, on: createSpring(0, 46) };
  });

  const log = createCase(LOG.width);
  fill(log, LOG.width, 30, SHELVES, () => false);
  {
    const { lines, path } = recording.largeFile;
    const name = path.split("/").at(-1)!;
    const width = LOG.width - 0.3;
    const plate = label(width, PLATE_HEIGHT - 0.4, (pen) => {
      const room = { width: width - 0.5, lines: 1, largest: 0.8 };
      fitFont(pen, name, room, (em) => `700 ${em}px ${fonts.mono}`);
      engrave(pen, name, 0.25, 1.4);
      pen.font = `800 1.3px ${fonts.body}`;
      engrave(pen, lines.toLocaleString("en-US"), 0.22, 3.2, NUMBER);
      pen.font = `600 0.72px ${fonts.body}`;
      engrave(pen, "lines", 0.27, 4.15, "#4a4843");
    }).mesh;
    clip(plate.material);
    add(log, plate, 0, PLATE_Y, FRONT + 0.176);
  }
  scene.add(log);
  const logX = createSpring(AWAY, 34);

  const share = createSpring(0, 30);
  const moving = (): Spring[] => [
    ...held.map(({ x }) => x),
    ...fronts.flatMap(({ on, turn, x }) => [...x, on, turn]),
    ...parts.map(({ on }) => on),
    pulled,
    aisle,
    raised,
    logX,
    share,
  ];

  /** Puts everything where its number says. */
  const place = (): void => {
    for (const { group, x } of held) {
      group.position.x = x.value;
      group.visible = x.value < AWAY - 1;
    }
    log.position.x = logX.value;
    log.visible = logX.value < AWAY - 1;
    fronts.forEach((front, index) => {
      const on = front.on.value;
      const hidden = index === 0 ? (parts[0]?.on.value ?? 0) : 0;
      const z = PLATE_Z + (1 - on) * 9;
      front.left.visible = on > 0.02 && hidden < 0.98;
      front.left.position.set(front.x[0].value, PLATE_Y, z);
      if (front.right) {
        front.right.visible = front.left.visible;
        front.right.position.set(front.x[1].value, PLATE_Y, z);
      }
      if (front.wheel) front.wheel.rotation.z = front.turn.value;
      for (const at of blocks[index]!.cases) held[at]!.name.visible = on < 0.9;
    });
    const first = (fronts[0]!.x[0].value + fronts[0]!.x[1].value) / 2;
    for (const { group, index, on } of parts) {
      const column = (index % 2) - 0.5;
      const row = 1.5 - Math.floor(index / 2);
      group.visible = on.value > 0.02;
      group.position.set(
        first + column * (PART[0] + 0.14),
        PLATE_Y + row * (PART[1] + 0.13),
        PLATE_Z + 0.34 + (1 - on.value) * 7,
      );
    }
    header.visible = raised.value > 0.02;
    header.position.set(
      first,
      HEIGHT + 0.85 + HEADER[1] / 2 + (1 - raised.value) * 5,
      FRONT - 0.2,
    );
    words.visible = pulled.value > 0.02;
    words.position.set(aisle.value - 0.4, 6.7, FRONT - 9 + pulled.value * 9.9);
    glow.position.set(aisle.value, 7, FRONT - 5);
    glow.intensity = pulled.value * 130;
    level.visible = share.value > 0.002;
    level.scale.x = Math.max(share.value * SCALE, 0.001);
    level.position.x = (share.value * SCALE) / 2;
    lineLight.emissiveIntensity = share.value > LINE ? 2.6 : 0.6;
  };

  const paintHeader = ({ number, text }: NonNullable<Pose["header"]>): void =>
    headerLabel.paint((pen) => {
      let x = 0.45;
      if (number !== undefined) {
        pen.font = `800 1.7px ${fonts.body}`;
        engrave(pen, String(number), x, 2.04, NUMBER);
        x += pen.measureText(String(number)).width + 0.4;
      }
      const largest = number === undefined ? 1.5 : 0.84;
      const room = { width: HEADER[0] - x - 0.3, lines: 2, largest };
      const em = fitFont(
        pen,
        text,
        room,
        (value) => `700 ${value}px ${fonts.body}`,
      );
      const lines = wrap(pen, text, room.width);
      const first =
        HEADER[1] / 2 + em * 0.36 - ((lines.length - 1) / 2) * em * 1.15;
      lines.forEach((line, index) =>
        engrave(pen, line, x, first + index * em * 1.15),
      );
    });

  const show = (pose: Pose, isCalm: boolean): void => {
    const { at, blocks: closed, share: full } = pose.row;
    const go = (spring: Spring, goal: number, wait = 0): void =>
      isCalm ? spring.put(goal) : spring.aim(goal, wait);
    // The old part closes block after block, and then the last messages move up.
    const isClosing = Boolean(closed) && fronts[0]!.on.goal === 0;
    const turnOf = (block = blocks.length): number =>
      isClosing ? block * 0.24 : 0;
    at.forEach((x, index) =>
      go(held[index]!.x, x ?? AWAY, turnOf(cases[index]!.block)),
    );
    go(share, full, isClosing ? 0.45 : 0);

    fronts.forEach((front, index) => {
      const isNew = front.on.goal === 0;
      closed?.[index]?.forEach((middle_, half) => {
        const spring = front.x[half]!;
        if (isNew) spring.put(middle_);
        else go(spring, middle_);
      });
      go(front.on, closed ? 1 : 0, isClosing ? 0.5 + turnOf(index) : 0);
      const isLit = pose.lit === blocks[index]!.summary;
      front.light.emissiveIntensity = isLit ? 2.2 : 0.5;
      go(front.turn, isLit ? -Math.PI * 1.5 : 0);
    });

    if (pose.paint && pose.row.aisle !== undefined) {
      // It comes out of the aisle, also when another one was open.
      if (Math.abs(aisle.value - pose.row.aisle) > 0.5) pulled.put(0);
      aisle.put(pose.row.aisle);
      glass.paint(pose.paint);
    }
    go(pulled, pose.paint ? 1 : 0, pose.paint && pulled.value < 0.5 ? 0.3 : 0);

    for (const { index, on } of parts)
      go(on, pose.hasParts ? 1 : 0, pose.hasParts ? index * 0.07 : 0);
    if (pose.header) paintHeader(pose.header);
    go(raised, pose.header ? 1 : 0, pose.hasParts ? 0.75 : 0);
    go(logX, pose.hasLog ? LOG.at : AWAY);
    place();
  };

  /** The corners of something flat that looks to the front, on the page. */
  const rectOf = (
    [x, y, z]: Point,
    width: number,
    height: number,
    view: View,
  ): Rect => {
    const corners = [-1, 1].flatMap((across) =>
      [-1, 1].map((up) =>
        project(
          [x + (across * width) / 2, y + (up * height) / 2, z],
          view,
          size,
        ),
      ),
    );
    const xs = corners.map(([left]) => left);
    const ys = corners.map(([, top]) => top);
    const [left, top] = [Math.min(...xs), Math.min(...ys)];
    return {
      left,
      top,
      width: Math.max(...xs) - left,
      height: Math.max(...ys) - top,
    };
  };

  return {
    glass: GLASS,
    show,
    empty() {
      for (const { x } of held) x.put(AWAY);
      for (const front of fronts) front.on.put(0);
      for (const { on } of parts) on.put(0);
      for (const spring of [pulled, raised, share]) spring.put(0);
      logX.put(AWAY);
      place();
    },
    prepare: () => renderer.compileAsync(scene, camera),
    step(seconds) {
      const isMoving = moving()
        .map((spring) => spring.step(seconds))
        .some(Boolean);
      place();
      return isMoving;
    },
    draw(view, isDark) {
      scene.environmentIntensity = isDark ? 0.5 : 0.92;
      sun.intensity = isDark ? 0.7 : 1.5;
      (ground.material as ShadowMaterial).opacity = isDark ? 0.5 : 0.1;
      camera.fov = (2 * Math.atan(view.height / 2 / DISTANCE) * 180) / Math.PI;
      camera.aspect = size.width / size.height;
      camera.position.set(...eyeOf(view));
      camera.lookAt(...view.at);
      camera.setViewOffset(
        size.width,
        size.height,
        (0.5 - view.x) * size.width,
        (0.5 - view.y) * size.height,
        size.width,
        size.height,
      );
      renderer.render(scene, camera);
    },
    resize(width, height, ratio) {
      size.width = width;
      size.height = height;
      renderer.setPixelRatio(ratio);
      renderer.setSize(width, height, false);
    },
    plateAt(index, view) {
      const { leftWidth, rightWidth, x } = fronts[index]!;
      const left = x[0].value - leftWidth / 2;
      // While it is open, its left half.
      const isOpen = Math.abs(x[1].value - x[0].value) > 5;
      const right =
        isOpen || !rightWidth
          ? x[0].value + leftWidth / 2
          : x[1].value + rightWidth / 2;
      return rectOf(
        [(left + right) / 2, PLATE_Y, PLATE_Z],
        right - left,
        PLATE_HEIGHT,
        view,
      );
    },
    signAt: (view) => rectOf(SIGN.at, SIGN.width, SIGN.height, view),
    dispose() {
      scene.traverse((object) => {
        if (!(object instanceof Mesh)) return;
        const mesh = object as Mesh<BufferGeometry, Material>;
        mesh.geometry.dispose();
        mesh.material.dispose();
      });
      for (const { texture } of sheets) texture.dispose();
      steel.dispose();
      studio.dispose();
      renderer.dispose();
    },
  };
}
