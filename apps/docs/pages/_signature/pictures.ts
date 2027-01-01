/**
 * A picture for each moment, where the press can't be drawn. Without a script there are two
 * of them, in `Still.astro`. All are made by `write-stills.ts`.
 */
const files: Record<string, string> = import.meta.glob("./stills/*.webp", {
  eager: true,
  import: "default",
  query: "?url",
});

/** By moment, then by layout and theme: `PICTURES.replaced["wide-light"]`. */
export const PICTURES: Record<string, Record<string, string>> = {};
for (const [path, url] of Object.entries(files)) {
  const [, moment, name] =
    /([^/]+)-((?:wide|medium)-(?:light|dark))\.webp$/u.exec(path) ?? [];
  if (moment && name) (PICTURES[moment] ??= {})[name] = url;
}
