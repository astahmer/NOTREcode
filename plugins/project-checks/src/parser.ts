/**
 * The parser, reached through a load of this module rather than imported by it: `oxc-parser` is a native addon kept out of
 * every bundle (`tooling/build-externals.ts`), and a Bun-compiled binary resolves each *static* import of its bundle at
 * startup, where no `node_modules` sits — every `notre` command stopped there with "Cannot find package 'oxc-parser'"
 * (2026-12-22, the release binary `apps/cli/test/build-targets.system.test.ts` builds). A host without it gets `undefined`,
 * and the caller then keeps every file it was asked about.
 *
 * Not a top-level await: Rolldown stops merging shared chunks in a whole bundle as soon as one of its modules has one, and
 * the CLI's entry then opened extra files on every start (`apps/cli/test/entry-chunk.test.ts`).
 */
export const loadParser = (): Promise<typeof import('oxc-parser') | undefined> =>
  import('oxc-parser').then(
    module => module,
    () => undefined,
  )
