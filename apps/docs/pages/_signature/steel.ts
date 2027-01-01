/** Brushed steel, and the studio whose lights it mirrors. */
import {
  CanvasTexture,
  Color,
  DoubleSide,
  ExtrudeGeometry,
  Mesh,
  MeshBasicMaterial,
  MeshPhysicalMaterial,
  PlaneGeometry,
  PMREMGenerator,
  RepeatWrapping,
  Scene,
  Shape,
  SRGBColorSpace,
} from "three";
import type {
  MeshPhysicalMaterialParameters,
  Texture,
  WebGLRenderer,
} from "three";

/** The same numbers each time, so that the picture and the scene are one. */
export const createRandom =
  (seed: number): (() => number) =>
  () =>
    (seed = (seed * 16_807) % 2_147_483_647) / 2_147_483_647;

const SIZE = 512;
function brush(use: "color" | "surface"): CanvasTexture {
  const isColor = use === "color";
  const random = createRandom(isColor ? 7 : 11);
  const canvas = document.createElement("canvas");
  canvas.width = canvas.height = SIZE;
  const pen = canvas.getContext("2d")!;
  pen.fillStyle = isColor ? "#f0f0ee" : "#8a8a8a";
  pen.fillRect(0, 0, SIZE, SIZE);
  for (let index = 0; index < 5200; index++) {
    const tone = isColor ? (random() < 0.5 ? 110 : 255) : random() * 255;
    const strength = isColor ? 0.02 + random() * 0.06 : 0.05 + random() * 0.16;
    pen.fillStyle = `rgb(${tone} ${tone} ${tone} / ${strength})`;
    const x = random() * SIZE;
    const y = random() * SIZE;
    const length = 60 + random() * 450;
    // Twice, so that it goes on at the other edge.
    pen.fillRect(x, y, length, 1);
    pen.fillRect(x - SIZE, y, length, 1);
  }
  const texture = new CanvasTexture(canvas);
  texture.wrapS = texture.wrapT = RepeatWrapping;
  texture.anisotropy = 8;
  if (isColor) texture.colorSpace = SRGBColorSpace;
  return texture;
}

export interface Steel {
  metal(
    options?: MeshPhysicalMaterialParameters & {
      /** How many units the texture covers. */
      over?: number;
    },
  ): MeshPhysicalMaterial;
  violet(options?: MeshPhysicalMaterialParameters): MeshPhysicalMaterial;
  black(options?: MeshPhysicalMaterialParameters): MeshPhysicalMaterial;
  dispose(): void;
}

export function createSteel(): Steel {
  const color = brush("color");
  const surface = brush("surface");
  const made: Texture[] = [color, surface];
  const at = (texture: CanvasTexture, over: number): CanvasTexture => {
    const copy = texture.clone();
    copy.repeat.set(1 / over, 1 / over);
    made.push(copy);
    return copy;
  };
  return {
    metal({ over = 9, ...options } = {}) {
      const rough = at(surface, over);
      return new MeshPhysicalMaterial({
        color: "#dedcd6",
        metalness: 1,
        roughness: 0.44,
        map: at(color, over),
        roughnessMap: rough,
        bumpMap: rough,
        bumpScale: 0.12,
        ...options,
      });
    },
    violet: (options) =>
      new MeshPhysicalMaterial({
        color: "#6a45e6",
        metalness: 0.55,
        roughness: 0.3,
        clearcoat: 0.6,
        clearcoatRoughness: 0.25,
        ...options,
      }),
    black: (options) =>
      new MeshPhysicalMaterial({
        color: "#2c2c2b",
        metalness: 0.65,
        roughness: 0.45,
        ...options,
      }),
    dispose() {
      for (const texture of made) texture.dispose();
    },
  };
}

/** A plate with round corners and a broken edge. Its middle is at 0, its face looks to +z. */
export function createPlate(
  width: number,
  height: number,
  depth: number,
  radius: number,
  bevel = 0.07,
): ExtrudeGeometry {
  const [x, y] = [width / 2 - bevel, height / 2 - bevel];
  const shape = new Shape()
    .moveTo(-x + radius, -y)
    .lineTo(x - radius, -y)
    .absarc(x - radius, -y + radius, radius, -Math.PI / 2, 0, false)
    .lineTo(x, y - radius)
    .absarc(x - radius, y - radius, radius, 0, Math.PI / 2, false)
    .lineTo(-x + radius, y)
    .absarc(-x + radius, y - radius, radius, Math.PI / 2, Math.PI, false)
    .lineTo(-x, -y + radius)
    .absarc(-x + radius, -y + radius, radius, Math.PI, Math.PI * 1.5, false);
  const geometry = new ExtrudeGeometry(shape, {
    depth: depth - 2 * bevel,
    bevelEnabled: true,
    bevelSize: bevel,
    bevelThickness: bevel,
    bevelSegments: 3,
    curveSegments: 12,
  });
  geometry.translate(0, 0, bevel - depth / 2);
  return geometry;
}

type Light = readonly [
  width: number,
  height: number,
  x: number,
  y: number,
  z: number,
  color: string,
  power: number,
];
const LIGHTS: readonly Light[] = [
  [13, 7, -1, 10, 2, "#ffffff", 3.4],
  [9, 5.5, -8.2, -2.8, 5.4, "#ffffff", 2.4],
  [5, 5, -10, 3, 3, "#8d8f91", 0.7],
  [8, 3, -4, -8.5, 5, "#6b6d6f", 0.5],
  [1.6, 14, -10.5, 2, -1, "#ffffff", 4],
  [2, 13, 10.5, 1, 2, "#fffaf2", 3],
  [15, 4, 0, 3.6, 10.5, "#ffffff", 2.3],
  [15, 3.4, 0, -3.6, 11, "#5d5f62", 0.7],
  [18, 1.1, 0, 0.9, 11.2, "#3a3b3d", 0.6],
  [12, 9, 9, -3.4, 7.6, "#ffffff", 1.5],
];

export function createStudio(renderer: WebGLRenderer): Texture {
  const studio = new Scene();
  studio.background = new Color("#b9bbbc");
  for (const [width, height, x, y, z, color, power] of LIGHTS) {
    const light = new Mesh(
      new PlaneGeometry(width, height),
      new MeshBasicMaterial({
        color: new Color(color).multiplyScalar(power),
        side: DoubleSide,
      }),
    );
    light.position.set(x, y, z);
    light.lookAt(0, 0, 0);
    studio.add(light);
  }
  const generator = new PMREMGenerator(renderer);
  const { texture } = generator.fromScene(studio, 0.025);
  generator.dispose();
  return texture;
}
