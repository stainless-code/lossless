/** Plays the scenes of the home page on the press, and opens what the visitor asks for. */
import { founds } from "../_home/scenes.ts";
import type { Found, SceneId } from "../_home/scenes.ts";
import { fontsOf, isCalm, startLoop } from "./loop.ts";
import type { Loop } from "./loop.ts";
import { PICTURES } from "./pictures.ts";
import type { Press, Rect } from "./press.ts";
import { blocks, sceneOf } from "./row.ts";
import { openPose, poseOf } from "./scene.ts";
import { between, NARROW, viewOf } from "./view.ts";
import type { View } from "./view.ts";

/** How long the camera needs from one view to the next, in seconds. */
const WAY = 0.9;
/** The header stays above the page. In pixels. */
const HEADER = 64;
const smooth = (share: number): number => share * share * (3 - 2 * share);

export function startStage(stage: HTMLElement): () => void {
  const find = <T extends Element = HTMLElement>(selector: string): T =>
    stage.querySelector<T>(selector)!;
  const all = <T extends HTMLElement = HTMLElement>(selector: string): T[] => [
    ...stage.querySelectorAll<T>(selector),
  ];
  const canvas = find<HTMLCanvasElement>("canvas");
  const value = find("[data-value]");
  const topics = find("[data-topics]");
  const status = find("[data-status]");
  const plates = all("[data-plate]");
  const sign = find("[data-sign]");
  const picture = find(".still");
  const fonts = fontsOf(canvas);
  const gone = new AbortController();
  const { signal } = gone;
  const timers = new Set<number>();

  let loop: Loop | undefined;
  let now: SceneId = "ask";
  let from: SceneId = "ask";
  let way = 1;
  /** What the press shows, also before it is there. */
  let show = (_press: Press, _isCalm: boolean): void => {};

  /** How far a hand has turned it. It comes back when it is let go. */
  const hand = { yaw: 0, lift: 0 };
  let isHeld = false;
  const viewNow = (): View => {
    const width = canvas.clientWidth;
    const to = viewOf(now, width);
    const view = way >= 1 ? to : between(viewOf(from, width), to, smooth(way));
    return { ...view, yaw: view.yaw + hand.yaw, lift: view.lift + hand.lift };
  };
  /** Whether it is still on its way back. */
  const comeBack = (seconds: number): boolean => {
    if (isHeld) return false;
    const left = isCalm() ? 0 : Math.exp(-seconds * 5);
    for (const turn of ["yaw", "lift"] as const)
      hand[turn] = Math.abs(hand[turn]) < 0.0005 ? 0 : hand[turn] * left;
    return hand.yaw !== 0 || hand.lift !== 0;
  };
  const put = (element: HTMLElement, rect: Rect): void => {
    // Large enough for a finger, also where the plate is narrow.
    const width = Math.max(rect.width, element === sign ? 0 : 24);
    const left = rect.left - (width - rect.width) / 2;
    element.style.translate = `${left.toFixed(1)}px ${rect.top.toFixed(1)}px`;
    element.style.width = `${width.toFixed(1)}px`;
    element.style.height = `${rect.height.toFixed(1)}px`;
  };

  const say = (text: string, sentence: string): void => {
    find("[data-says]").textContent = sentence;
    if (value.textContent === text) return;
    value.textContent = text;
    value.toggleAttribute("data-long", text.length > 8);
    delete value.dataset.new;
    value.offsetWidth;
    value.dataset.new = "";
  };
  const press = (
    selector: string,
    isPressed: (button: HTMLElement) => boolean,
  ): void => {
    for (const button of all(selector))
      button.setAttribute("aria-pressed", String(isPressed(button)));
  };

  /** The picture of this moment, where the press can't be drawn. */
  const showPicture = (moment: string): void => {
    stage.dataset.moment = moment;
    if (stage.dataset.flat === undefined) return;
    for (const [name, url] of Object.entries(PICTURES[moment] ?? {}))
      picture.style.setProperty(`--${name}`, `url("${url}")`);
  };
  const goFlat = (): void => {
    stage.dataset.flat = "";
    showPicture(stage.dataset.moment ?? "ask");
  };

  /** What the press does now, and from where it is seen. */
  const play = (id: SceneId, next: typeof show, moment: string = id): void => {
    if (id !== now) {
      from = now;
      now = id;
      way = isCalm() ? 1 : 0;
    }
    show = next;
    showPicture(moment);
    if (loop) show(loop.press, isCalm());
    loop?.ask();
  };
  const showScene = (id: SceneId, byVisitor = false): void => {
    const scene = sceneOf(id);
    play(id, (object, calm) => {
      if (id === "fills" && byVisitor && !calm) object.empty();
      object.show(poseOf(scene, object.glass, fonts), calm);
    });
    press("[data-pick]", ({ dataset }) => dataset.pick === id);
    press("[data-topic]", ({ dataset }) => dataset.topic === "0");
    press("[data-plate]", () => false);
    topics.toggleAttribute("data-off", id !== "ask");
    for (const plate of plates)
      plate.hidden = id !== "ask" && id !== "replaced";
    find("[data-about]").textContent = scene.text;
    say(scene.value, scene.says);
    if (byVisitor)
      status.textContent = `${scene.value} ${scene.says} ${scene.text}`;
  };
  const ask = (found: Found, topic: string): void => {
    if (now !== "ask") showScene("ask");
    play(
      "ask",
      (object, calm) =>
        object.show(poseOf(sceneOf("ask"), object.glass, fonts, found), calm),
      topic === "0" ? "ask" : `ask-${topic}`,
    );
    press("[data-topic]", ({ dataset }) => dataset.topic === topic);
    press("[data-plate]", () => false);
    say(found.words, "word for word, from the message itself.");
    status.textContent = `${found.question} ${found.text}`;
  };
  const open = (index: number): void => {
    const { covers, summary } = blocks[index]!;
    if (now !== "ask") showScene("ask");
    play("ask", (object, calm) =>
      object.show(openPose(sceneOf("ask"), object.glass, fonts, summary), calm),
    );
    press("[data-topic]", () => false);
    press("[data-plate]", ({ dataset }) => dataset.plate === String(index));
    const many = covers.length === 1 ? "message" : "messages";
    say(
      `#${summary}`,
      covers.length === 1
        ? "is a summary. It stands for 1 message, which is still there."
        : `is a summary. It stands for ${covers.length} messages, and they are all still there.`,
    );
    status.textContent = `Summary ${summary} stands for ${covers.length} ${many}. ${covers
      .map((message) => find(`[data-message="${message}"]`).textContent)
      .join(" ")}`;
  };

  const object = find(".object");
  let grip: { id: number; x: number; y: number } | undefined;
  const limit = (value: number, least: number, most: number): number =>
    Math.min(Math.max(value, least), most);
  object.addEventListener(
    "pointerdown",
    ({ button, clientX, clientY, pointerId }) => {
      if (!loop || button !== 0) return;
      grip = { id: pointerId, x: clientX, y: clientY };
    },
    { signal },
  );
  object.addEventListener(
    "pointermove",
    ({ buttons, clientX, clientY, pointerId, pointerType }) => {
      // It can be let go outside.
      if (buttons === 0) grip = undefined;
      if (grip?.id !== pointerId) return;
      const [x, y] = [clientX - grip.x, clientY - grip.y];
      if (!isHeld) {
        // A press on a summary opens it. Only a pull turns the whole.
        if (Math.hypot(x, y) < (pointerType === "touch" ? 16 : 10)) return;
        isHeld = true;
        object.setPointerCapture(pointerId);
        object.toggleAttribute("data-held", true);
      }
      // The front stays under the hand.
      hand.yaw = limit(x * -0.003, -0.22, 0.55);
      hand.lift = limit(y * 0.0025, -0.12, 0.22);
      loop?.ask();
    },
    { signal },
  );
  for (const end of ["pointerup", "pointercancel"] as const)
    object.addEventListener(
      end,
      () => {
        grip = undefined;
        isHeld = false;
        object.removeAttribute("data-held");
        loop?.ask();
      },
      { signal },
    );

  /** On a small phone the keys can be used while the press is above the screen. */
  const bringIntoSight = (): void => {
    const { height, top } = canvas.getBoundingClientRect();
    if (canvas.clientWidth > NARROW || top > HEADER - height * 0.15) return;
    scrollBy({
      top: top - HEADER,
      behavior: isCalm() ? "instant" : "smooth",
    });
  };

  const later = (run: () => void, after: number): void => {
    timers.add(window.setTimeout(run, after));
  };
  /** From the first key on, the visitor decides, also when the press comes later. */
  let isTaken = false;
  const takeOver = (): void => {
    isTaken = true;
    for (const timer of timers) clearTimeout(timer);
    timers.clear();
  };
  stage.addEventListener(
    "click",
    ({ target }) => {
      const button = (target as Element).closest<HTMLElement>(
        "[data-pick], [data-topic], [data-plate]",
      );
      if (!button) return;
      takeOver();
      bringIntoSight();
      const { pick, plate, topic } = button.dataset;
      if (pick) showScene(pick as SceneId, true);
      else if (topic) ask(founds[Number(topic)]!, topic);
      else open(Number(plate));
    },
    { signal },
  );

  document.addEventListener(
    "change",
    ({ target }) => {
      const isAgent =
        target instanceof HTMLSelectElement && target.matches("[data-agent]");
      const { only } = sceneOf(now);
      if (!isAgent || !only || target.value === only) return;
      takeOver();
      showScene("ask");
    },
    { signal },
  );

  const isReplay = stage.dataset.moment !== undefined;
  showScene(isReplay ? "fills" : "ask");
  from = now;
  way = 1;

  const start = async (): Promise<void> => {
    loop = await startLoop(
      canvas,
      signal,
      (object, seconds) => {
        way = Math.min(way + seconds / WAY, 1);
        const isBack = !comeBack(seconds);
        const view = viewNow();
        plates.forEach((plate, index) =>
          put(plate, object.plateAt(index, view)),
        );
        put(sign, object.signAt(view));
        // The first picture is there: it is the same as the one below it.
        stage.dataset.ready = "";
        return { view, isMoving: way < 1 || !isBack };
      },
      (object) => show(object, true),
    );
    // Without it, the picture of the answer stays, and the words still change.
    if (!loop && !signal.aborted) {
      goFlat();
      if (isReplay && !isTaken) showScene("ask");
      return;
    }
    if (!isReplay || isTaken) return;
    later(() => showScene("replaced"), 1100);
    later(() => showScene("ask"), 3900);
  };
  canvas.addEventListener(
    "webglcontextlost",
    () => {
      loop?.stop();
      loop = undefined;
      goFlat();
      delete stage.dataset.ready;
    },
    { signal },
  );
  // First the page, then the press.
  const idle = window.requestIdleCallback ?? ((run) => setTimeout(run, 200));
  const begin = (): void => void idle(() => void start(), { timeout: 1500 });
  if (document.readyState === "complete") begin();
  else addEventListener("load", begin, { once: true, signal });

  return () => {
    gone.abort();
    takeOver();
    loop?.stop();
  };
}
