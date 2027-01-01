/** A canvas to write on, for the steel and the glass. Apart from `paint.ts`, because it needs three.js. */
import { CanvasTexture, SRGBColorSpace } from "three";

import type { Pen } from "./paint.ts";

export interface Sheet {
  texture: CanvasTexture;
  paint: (this: void, draw: (pen: Pen) => void) => void;
}

/** A piece of paper of this size, as a texture. */
export function createSheet(width: number, height: number, detail = 72): Sheet {
  const canvas = document.createElement("canvas");
  canvas.width = Math.round(width * detail);
  canvas.height = Math.round(height * detail);
  const pen = canvas.getContext("2d")!;
  pen.scale(detail, detail);
  const texture = new CanvasTexture(canvas);
  texture.colorSpace = SRGBColorSpace;
  texture.anisotropy = 8;
  return {
    texture,
    paint(draw) {
      pen.clearRect(0, 0, width, height);
      pen.textAlign = "left";
      draw(pen);
      texture.needsUpdate = true;
    },
  };
}
