/** What is written on the steel and on the glass. All sizes are in units of the drawing. */
export type Pen = CanvasRenderingContext2D;
export interface Fonts {
  body: string;
  mono: string;
}

export const VIOLET = "#7a57f2";
const WHITE = "#f3f0ff";
const QUIET = "#b3a7d6";

/** Cut into the steel: dark, with light on the lower edge. */
export function engrave(
  pen: Pen,
  text: string,
  x: number,
  y: number,
  color = "#161615",
): void {
  pen.fillStyle = "rgb(255 255 255 / 0.6)";
  pen.fillText(text, x, y + 0.028);
  pen.fillStyle = color;
  pen.fillText(text, x, y);
}

export function wrap(pen: Pen, text: string, width: number): string[] {
  const lines = [""];
  for (const word of text.split(" ")) {
    const line = lines.at(-1)!;
    const longer = line ? `${line} ${word}` : word;
    if (line && pen.measureText(longer).width > width) lines.push(word);
    else lines[lines.length - 1] = longer;
  }
  return lines;
}

/** Sets the largest font in which the text needs no more lines than that. */
export function fitFont(
  pen: Pen,
  text: string,
  room: { width: number; lines: number; largest: number },
  font: (size: number) => string,
): number {
  let size = room.largest;
  pen.font = font(size);
  const fits = (): boolean => {
    const lines = wrap(pen, text, room.width);
    return (
      lines.length <= room.lines &&
      lines.every((line) => pen.measureText(line).width <= room.width)
    );
  };
  while (size > 0.2 && !fits()) {
    size -= 0.03;
    pen.font = font(size);
  }
  return size;
}

/** The dark glass behind the words, with its title. */
function glass(
  pen: Pen,
  { body }: Fonts,
  title: string,
  width: number,
  height: number,
): void {
  const light = pen.createRadialGradient(
    width / 2,
    height / 2,
    1,
    width / 2,
    height / 2,
    width * 0.7,
  );
  light.addColorStop(0, "#2c1e56");
  light.addColorStop(1, "#140e28");
  pen.fillStyle = light;
  pen.fillRect(0, 0, width, height);
  pen.fillStyle = "#b5a8e0";
  pen.font = `600 0.58px ${body}`;
  pen.fillText(title, 0.62, 1.12);
}

/** A message word for word. What was asked for is marked. */
export function paintWords(
  pen: Pen,
  fonts: Fonts,
  size: readonly [width: number, height: number],
  { text, title, words }: { title: string; text: string; words: string },
): void {
  const [width, height] = size;
  glass(pen, fonts, title, width, height);
  const room = { width: width - 1.3, lines: 4, largest: 1.5 };
  const em = fitFont(
    pen,
    text,
    room,
    (value) => `700 ${value}px ${fonts.body}`,
  );
  const from = text.indexOf(words);
  const to = from + words.length;
  const lines = wrap(pen, text, room.width);
  const step = em * 1.2;
  const top = 1.5 + (height - 1.7 - lines.length * step) / 2 + em * 0.95;
  let at = 0;
  lines.forEach((line, index) => {
    const y = top + index * step;
    let x = 0.65;
    const start = Math.min(Math.max(from - at, 0), line.length);
    const end = Math.min(Math.max(to - at, 0), line.length);
    for (const [part, isFound] of [
      [line.slice(0, start), false],
      [line.slice(start, end), true],
      [line.slice(end), false],
    ] as const) {
      const wide = pen.measureText(part).width;
      if (isFound && part) {
        pen.fillStyle = VIOLET;
        pen.beginPath();
        pen.roundRect(
          x - em * 0.1,
          y - em * 0.86,
          wide + em * 0.2,
          em * 1.1,
          em * 0.14,
        );
        pen.fill();
      }
      pen.fillStyle = isFound ? "#ffffff" : WHITE;
      pen.fillText(part, x, y);
      x += wide;
    }
    at += line.length + 1;
  });
}

export interface ListLine {
  mark: string;
  text: string;
  isCode: boolean;
  isLoud: boolean;
}

/** Every message behind a summary. */
export function paintList(
  pen: Pen,
  fonts: Fonts,
  size: readonly [width: number, height: number],
  title: string,
  list: readonly ListLine[],
): void {
  const [width, height] = size;
  glass(pen, fonts, title, width, height);
  const room = { width: width - 2.3, height: height - 2 };
  const fontOf = (isCode: boolean, em: number): string =>
    isCode ? `600 ${em * 0.9}px ${fonts.mono}` : `600 ${em}px ${fonts.body}`;
  const linesAt = (em: number): string[][] =>
    list.map(({ isCode, text }) => {
      pen.font = fontOf(isCode, em);
      return wrap(pen, text, room.width);
    });
  /** Lines stand close together, and messages a little apart. */
  const heightOf = (lines: string[][], em: number): number =>
    lines.reduce((sum, each) => sum + each.length * 1.2 + 0.45, 0) * em;
  const fits = (em: number): boolean => {
    const lines = linesAt(em);
    return (
      heightOf(lines, em) <= room.height &&
      lines.every((each, index) => {
        pen.font = fontOf(list[index]!.isCode, em);
        return each.every((line) => pen.measureText(line).width <= room.width);
      })
    );
  };
  let em = 0.9;
  while (em > 0.2 && !fits(em)) em -= 0.02;
  let y = 1.65 + em;
  linesAt(em).forEach((lines, index) => {
    const { isCode, isLoud, mark } = list[index]!;
    pen.font = `600 ${em * 0.9}px ${fonts.mono}`;
    pen.fillStyle = "#9285bd";
    pen.fillText(mark, 0.62, y);
    pen.font = fontOf(isCode, em);
    pen.fillStyle = isLoud ? "#ffffff" : QUIET;
    for (const line of lines) {
      pen.fillText(line, 1.75, y);
      y += em * 1.2;
    }
    y += em * 0.45;
  });
}

/** Text of a program, as much as there is room for. */
export function paintCode(
  pen: Pen,
  fonts: Fonts,
  size: readonly [width: number, height: number],
  title: string,
  text: string,
): void {
  const [width, height] = size;
  glass(pen, fonts, title, width, height);
  pen.font = `600 0.46px ${fonts.mono}`;
  pen.fillStyle = WHITE;
  const step = 0.72;
  const count = Math.floor((height - 1.9) / step);
  const lines = text
    .split("\n")
    .flatMap((line) => wrap(pen, line, width - 1.2))
    .slice(0, count);
  lines.forEach((line, index) => {
    pen.globalAlpha = 1 - Math.max(0, index - count + 4) * 0.22;
    pen.fillText(line, 0.62, 2.1 + index * step);
  });
  pen.globalAlpha = 1;
}
