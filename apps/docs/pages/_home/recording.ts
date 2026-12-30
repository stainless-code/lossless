/**
 * What `apps/examples/record.ts` writes down of a real session, for the first screen of the
 * home page. `recording.json` has this shape.
 */
export interface Row {
  id: string;
  role: "user" | "agent" | "read";
  text: string;
  tokens: number;
}

export interface Summary {
  id: number;
  text: string;
  tokens: number;
  /** The rows whose words it stands for. */
  covers: readonly string[];
  /** The smaller summaries that it was made of. */
  parts: readonly number[];
}

/** One request to the model: what it got, and how full its context was. */
export interface Moment {
  tokens: number;
  summaries: readonly number[];
  rows: readonly string[];
}

export interface Recording {
  versions: { pi: string; lossless: string };
  /** Tokens that fit into the context of the model. */
  window: number;
  rows: readonly Row[];
  summaries: readonly Summary[];
  /** The last request before the old part was replaced, the first one after, and the answer. */
  moments: { full: Moment; replaced: Moment; answered: Moment };
  /** The requests that wrote the summaries. */
  calls: { count: number; tokens: number };
  /** What was asked at the end, what the model searched for, and what came back. */
  asks: readonly {
    question: string;
    search: string;
    found: string;
    /** The row with the words, which no summary has. */
    row: string;
    words: string;
    answer: string;
  }[];
  /** A day later, in another session of the same project. */
  nextDay: { question: string; pointer: string; found: string; answer: string };
  /** A file that is too long for a summary, and the description that stands in for it. */
  largeFile: {
    question: string;
    path: string;
    characters: number;
    lines: number;
    /** Its first lines. */
    start: readonly string[];
    description: string;
  };
  /** The same moment twice: what the model has of the old part. */
  twice: { alone: string; lossless: string };
}
