/**
 * The files `tsrs -p tsconfig.json` reads, as the globs the typecheck gate hashes, derived from the same `include`
 * list so the two cannot drift: every directory in `include` is walked for TypeScript, and the files that change what
 * those sources mean — the two tsconfigs, the manifests and the lockfile that pin TypeScript itself — are always read.
 * So is all of `tooling/`: a listed file imports from folders `include` does not list (`vitest.config.ts` reads
 * `tooling/heavy-queue`), and a key without them called a type error there "no input changed".
 */
const pinned: ReadonlyArray<string> = ['package.json', 'pnpm-lock.yaml', 'tsconfig.base.json', 'tsconfig.json', 'tooling/**/*.ts', 'tooling/**/*.json']

export const typecheckInputs = (include: ReadonlyArray<string>): ReadonlyArray<string> => [
  ...include.map(entry => (/\.(?:ts|tsx|mts|cts)$/u.test(entry) ? entry : `${entry.replace(/\/+$/u, '')}/**/*.ts`)),
  ...include
    .filter(entry => !/\.(?:ts|tsx|mts|cts)$/u.test(entry))
    .flatMap(entry => ['tsx', 'mts', 'cts'].map(extension => `${entry.replace(/\/+$/u, '')}/**/*.${extension}`)),
  '**/package.json',
  ...pinned,
]
