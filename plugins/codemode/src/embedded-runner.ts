/**
 * The sandbox child a compiled binary carries inside itself, replaced in the `notre` bundle by `apps/cli/build.ts` (its
 * rolldown `load` hook answers this module with the built sandbox runner). A module of its own, imported lazily, because
 * a boot that runs no program must not load its bytes. A source checkout leaves it `null`: the runner's own source is
 * beside this package, and a Node bundle finds `codemode/sandbox-runner.mjs` beside itself; only a binary, whose files
 * live in an embedded file system a `node` child cannot read, needs it written out (`runner-file.ts`).
 */
export const embeddedRunner: EmbeddedRunner | null = null

export interface EmbeddedRunner {
  /** Names the content, so two builds of one tree extract to one directory and another build never reads a stale one. */
  readonly id: string
  /** `{ "sandbox-runner.mjs": … }` as gzipped JSON in base64. */
  readonly gzip: string
}
