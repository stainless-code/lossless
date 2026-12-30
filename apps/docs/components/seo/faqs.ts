export interface Faq {
  question: string;
  /** Markdown with links and code. */
  answer: string;
}

/** The questions of the help page. They come with that page. */
export const FAQS: readonly Faq[] = [];
