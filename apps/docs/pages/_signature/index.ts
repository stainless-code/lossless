/**
 * What others need to know about the object that stands for the product: these facts,
 * `Stage.astro` for the home page, `Story.astro` for the page about it, and
 * the drawings of the roadmap and the changelog. Nobody outside imports from a folder in here, and no text
 * outside says what it is.
 */
interface Picture {
  src: string;
  alt: string;
  width: number;
  height: number;
}

/** The page that tells where the object comes from. */
export const story: {
  href: string;
  /** On a link to it. */
  label: string;
  /** For search results. */
  title: string;
  description: string;
} = {
  href: "/story",
  label: "The story behind it",
  title: "The story behind the sliding press of Lossless",
  description:
    "Why a row of steel bookcases stands for Lossless: a full library in 1886, a sum by Gladstone from 1890, and one open aisle for the words that you ask for.",
};

/** For shared links. */
export const share: { home: Picture } = {
  home: {
    src: "/home.png",
    alt: "A row of steel bookcases on rails. The old ones are closed behind numbered summaries. One aisle is open, with the exact words that somebody asked for.",
    width: 1200,
    height: 630,
  },
};
