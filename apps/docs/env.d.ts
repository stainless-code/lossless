/** Astro's compiler reads these, TypeScript only needs to know that they exist. */
declare module "*.astro" {
  const component: (props: Record<string, unknown>) => unknown;
  export default component;
}

/** Vite puts the addresses of files there. */
interface ImportMeta {
  glob(
    pattern: string,
    options: { eager: true; import: "default"; query: "?url" },
  ): Record<string, string>;
}

/** The scripts run with Bun. This repo has no types for it, so here is what they use. */
declare const Bun: {
  YAML: { parse(text: string): unknown };
  build(options: {
    entrypoints: string[];
    format: "iife";
    minify: boolean;
    target: "browser";
  }): Promise<{ outputs: { text(): Promise<string> }[] }>;
  sleep(milliseconds: number): Promise<void>;
  spawn(
    command: string[],
    options: { cwd: string; stderr: "ignore"; stdout: "ignore" },
  ): { kill(): void };
  Glob: new (pattern: string) => { scanSync(folder: string): Iterable<string> };
};

/** Its tests, too: only what they use. */
declare module "bun:test" {
  interface Matchers {
    not: Matchers;
    toBe(value: unknown): void;
    toContain(value: string): void;
    toEqual(value: unknown): void;
  }
  export function describe(name: string, run: () => void): void;
  export function test(name: string, run: () => void | Promise<void>): void;
  export function expect(value: unknown): Matchers;
}
