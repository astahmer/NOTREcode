/**
 * The isolated plugin child a compiled binary carries inside itself (M73), replaced in the `notre` bundle by
 * `apps/cli/build.ts` (its rolldown `load` hook answers this module with the built `dist/isolation/` tree). A module of its
 * own, imported lazily, because the bundler swaps a whole module and a boot that isolates nothing must not load its bytes.
 * A source checkout leaves it `null`: the runner's own source is beside the package, and a Node bundle finds
 * `dist/isolation/` beside itself; only a binary, whose files live in an embedded file system a `node` child cannot read,
 * needs these written out (`childFilesFor` in `child-files.ts`).
 */
export const embeddedChild: EmbeddedChild | null = null

export interface EmbeddedChild {
  /** Names the content, so two builds of one tree extract to one directory and another build never reads a stale one. */
  readonly id: string
  /** `{ "isolate-runner.mjs": …, "chunks/x.mjs": … }` as gzipped JSON in base64: a quarter of its size in the binary. */
  readonly gzip: string
}
