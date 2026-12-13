// The one Vite feature the viewer uses beyond plain imports (sample-files.ts); declared here
// instead of loading all of vite/client's ambient types.
interface ImportMeta {
  glob(
    pattern: string,
    options: { query: "?url"; import: "default"; eager: true },
  ): Record<string, string>;
}
