/**
 * Moves the lines on the desk from one scene to the next. Where they lie was worked out
 * while the page was built, so nothing is computed or created here.
 */
import type { Found, SceneId } from "../../_home/scenes.ts";
import type { Place, Side } from "./layout.ts";

type Thread = Found & { thread: string };

interface SceneData {
  id: SceneId;
  text: string;
  value: string;
  says: string;
  sides: readonly string[];
  /** Percent of the context. */
  full: number;
  places: Record<Side, Record<string, Place>>;
  found?: Thread;
}

export interface StageData {
  scenes: SceneData[];
  founds: Thread[];
}

const SIDES = { left: ".paper", right: ".screen" } as const;

export function startStage(stage: HTMLElement): () => void {
  const find = <T extends Element = HTMLElement>(selector: string): T =>
    stage.querySelector<T>(selector)!;
  const all = (selector: string): HTMLElement[] => [
    ...stage.querySelectorAll<HTMLElement>(selector),
  ];
  const { founds, scenes } = JSON.parse(
    find("[data-scenes]").textContent,
  ) as StageData;
  const desk = find("[data-desk]");
  const words = find("[data-words]");
  const value = find("[data-value]");
  const topics = find(".topics");
  const listening = new AbortController();
  const { signal } = listening;
  const timers = new Set<number>();
  const lines = Object.fromEntries(
    Object.entries(SIDES).map(([side, selector]) => [
      side,
      new Map(
        all(`${selector} [data-key]`).map((line) => [line.dataset.key!, line]),
      ),
    ]),
  ) as Record<Side, Map<string, HTMLElement>>;

  const say = (text: string, sentence: string): void => {
    find("[data-says]").textContent = sentence;
    if (value.textContent === text) return;
    value.textContent = text;
    value.toggleAttribute("data-long", text.length > 8);
    delete value.dataset.new;
    value.offsetWidth;
    value.dataset.new = "";
  };

  /** Lights up one line on the left, and what stands for it on the right. */
  const light = (
    left: readonly string[],
    right?: string,
    how: "lit" | "soft" = "lit",
  ): void => {
    for (const [key, line] of lines.left) {
      line.toggleAttribute("data-lit", how === "lit" && left.includes(key));
      line.toggleAttribute("data-soft", how === "soft" && left.includes(key));
    }
    for (const [key, line] of lines.right)
      line.toggleAttribute("data-lit", key === right);
    for (const band of all("[data-band]")) {
      band.toggleAttribute(
        "data-lit",
        how === "soft" && band.dataset.band === right,
      );
    }
  };

  const showFound = ({
    line,
    question,
    search,
    summary,
    text,
    thread,
    words: said,
  }: Thread) => {
    find("[data-question]").textContent = question;
    find("[data-search]").textContent = search;
    find<SVGPathElement>("[data-thread]").setAttribute("d", thread);
    const mark = document.createElement("mark");
    mark.textContent = said;
    const [before = "", after = ""] = text.split(said);
    words.replaceChildren(before, mark, after);
    light([line], summary);
  };

  const press = (
    selector: string,
    isPressed: (button: HTMLElement) => boolean,
  ): void => {
    for (const button of all(selector)) {
      button.setAttribute("aria-pressed", String(isPressed(button)));
    }
  };

  const show = (id: SceneId, byVisitor = false): void => {
    const scene = scenes.find((each) => each.id === id)!;
    delete desk.dataset.start;
    desk.dataset.scene = id;
    for (const side of ["left", "right"] as const) {
      for (const [key, line] of lines[side]) {
        const [top, height, isShown] = scene.places[side][key]!;
        line.style.setProperty("--y", `${top}rem`);
        line.style.setProperty("--h", `${height}rem`);
        line.style.setProperty("--o", String(isShown));
        const button = line.querySelector("button");
        if (button) button.tabIndex = isShown ? 0 : -1;
      }
    }
    find("[data-meter]").style.setProperty("--full", String(scene.full));
    if (scene.found) showFound(scene.found);
    else light([]);
    press("[data-pick]", ({ dataset }) => dataset.pick === id);
    press("[data-topic]", ({ dataset }) => dataset.topic === "0");
    topics.toggleAttribute("data-off", id !== "ask");
    all("[data-side]").forEach(
      (side, index) => (side.textContent = scene.sides[index]!),
    );
    find("[data-about]").textContent = scene.text;
    say(scene.value, scene.says);
    if (byVisitor)
      find("[data-status]").textContent = `${scene.value} ${scene.says}`;
  };

  const later = (run: () => void, after: number): void => {
    timers.add(window.setTimeout(run, after));
  };
  const takeOver = (): void => {
    for (const timer of timers) clearTimeout(timer);
    timers.clear();
    desk.dataset.moves = "";
  };

  if (desk.dataset.start !== undefined) {
    show("fills");
    desk.offsetWidth;
    desk.dataset.moves = "";
    later(() => show("replaced"), 1300);
    later(() => show("ask"), 3100);
  } else {
    show("ask");
  }

  stage.addEventListener(
    "click",
    (event) => {
      const target = (event.target as Element).closest<HTMLElement>(
        "[data-pick], [data-topic], [data-covers]",
      );
      if (!target) return;
      takeOver();
      const { covers, pick, topic } = target.dataset;
      if (pick) show(pick as SceneId, true);
      else if (topic) {
        const found = founds[Number(topic)]!;
        if (desk.dataset.scene !== "ask") show("ask");
        showFound(found);
        press("[data-topic]", (button) => button === target);
        say(found.words, "word for word, from the message itself.");
        find("[data-status]").textContent = `${found.question} ${found.text}`;
      } else if (covers) {
        const keys = covers.split(" ");
        const { key } = target.parentElement!.dataset;
        if (desk.dataset.scene === "ask") show("replaced");
        light(keys, key, "soft");
        const isOne = keys.length === 1;
        say(
          `#${key!.slice(1)}`,
          `stands for ${keys.length} ${isOne ? "message" : "messages"}, and they are all still there.`,
        );
        find("[data-status]").textContent =
          `Summary ${key!.slice(1)}, ${keys.length} messages`;
      }
    },
    { signal },
  );

  return () => {
    listening.abort();
    takeOver();
  };
}
