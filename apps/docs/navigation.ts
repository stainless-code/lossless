/**
 * The one list of pages: the header, the sidebar, and the previous and next links read it.
 * It follows what a reader chooses: which agent, when the old part is replaced, which model
 * writes the summaries, and where everything is kept.
 */
export const header = [
  { label: "Docs", path: "/", href: "/start/introduction" },
  { label: "Compare", path: "/compare" },
  { label: "Roadmap", path: "/roadmap" },
  { label: "Changelog", path: "/changelog" },
];

export const sidebar = [
  {
    label: "Start",
    items: ["/start/introduction", "/start/cost", "/help"],
  },
  {
    label: "Your agent",
    items: ["/agents", "/agents/pi", "/agents/opencode", "/agents/deepseek"],
  },
  {
    label: "What you choose",
    items: [
      "/settings/when-to-replace",
      "/settings/summary-model",
      "/settings/where-it-is-kept",
      "/settings/search-only",
    ],
  },
  {
    label: "Guides",
    items: [
      "/guides/find-something",
      "/guides/earlier-sessions",
      "/guides/large-files",
      "/guides/look-inside",
      "/guides/repair-summaries",
      "/guides/secrets",
      "/guides/another-computer",
      "/guides/clean-up",
      "/guides/remove",
    ],
  },
  {
    label: "Build your own",
    items: [
      "/engine/first-loop",
      "/engine/your-model",
      "/engine/when-to-replace",
      "/engine/tools",
      "/engine/test",
    ],
  },
  {
    label: "How it works",
    items: [
      "/concepts/how-it-works",
      "/concepts/summaries",
      "/concepts/what-is-kept",
      "/concepts/counting",
      "/concepts/principles",
    ],
  },
  {
    label: "Reference",
    items: [
      "/reference/pi-commands",
      "/reference/pi-settings",
      "/reference/opencode-commands",
      "/reference/opencode-settings",
      "/reference/tools",
      "/reference/files",
      "/reference/limits",
      "/reference/imports",
      "/reference/updating",
      "/reference/words",
      "/reference/api",
    ],
  },
];
