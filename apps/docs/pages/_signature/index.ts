/**
 * What others need to know about the object that stands for the product. It isn't chosen
 * yet. When it is, only this folder changes: these facts, `Stage.astro` for the home page
 * and `Still.astro` for a picture of it. Nobody outside imports from a folder in here.
 */
interface Picture {
  src: string;
  alt: string;
  width: number;
  height: number;
}

/** The page that tells where the object comes from. No link and no address without one. */
export const story: null | { href: string; label: string } = null;

/** For shared links. */
export const share: { home: Picture } = {
  home: {
    src: "/home.png",
    alt: "On the left a whole session. On the right what the model gets: three summaries, the last messages, and the exact words that somebody asked for.",
    width: 1200,
    height: 630,
  },
};
