/** First hits of an empty search, and the links on the 404 page. */
export const CURATED_POPULAR = [
  { route: "/agents/pi", label: "Lossless in Pi" },
  { route: "/agents/opencode", label: "Lossless in OpenCode" },
  { route: "/guides/find-something", label: "The agent forgot something" },
  { route: "/guides/look-inside", label: "See what it does" },
  {
    route: "/settings/when-to-replace",
    label: "When the old part is replaced",
  },
  { route: "/reference/tools", label: "The tools of the model" },
] as const;
