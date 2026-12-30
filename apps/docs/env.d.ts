/** Astro's compiler reads these, TypeScript only needs to know that they exist. */
declare module "*.astro" {
  const component: (props: Record<string, unknown>) => unknown;
  export default component;
}

/** The scripts run with Bun. This repo has no types for it, so here is what they use. */
declare const Bun: {
  YAML: { parse(text: string): unknown };
  semver: { order(a: string, b: string): number };
  Glob: new (pattern: string) => { scanSync(folder: string): Iterable<string> };
};
