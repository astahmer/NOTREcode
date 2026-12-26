/**
 * The repository's generated and derived paths, as one shared predicate: what `regen` owns plus the evidence it does not
 * write (recorded transcripts, captures, screenshots, budget files the lander measures). The lander restores them from
 * main, the conflict resolver takes main's copy, and a landed-copy check ignores changes on them.
 */

export const pnpmLockFile = 'pnpm-lock.yaml'
export const sdkOperationsFile = 'packages/sdk/src/generated/operations.ts'
export const docsReferenceFiles = ['docs/reference/commands.md', 'docs/reference/config.md', 'docs/reference/operations.md'] as const
export const aliasLevelsFile = 'apps/cli/src/command-aliases.gen.ts'
export const pluginIslandsFile = 'apps/web/src/web/plugin-islands.gen.ts'
export const themeDecorationsFile = 'apps/web/src/web/theme-decorations.gen.ts'
export const kitSourcesFile = 'plugins/ui-kit/src/kit-sources.gen.ts'
export const pageRoutesFile = 'apps/web/src/web/page-routes.gen.ts'
export const webClientsFile = 'apps/web/src/web/web-clients.gen.ts'
export const askedOperationsFile = 'apps/web/src/web/asked-operations.gen.ts'
export const pluginWebApiFile = 'apps/web/src/web/plugin-web-api.gen.ts'
/** The threads a plugin shows beside a thread (`@notrecode/web-plugin/side-thread`). */
export const sideThreadsFile = 'apps/web/src/web/side-threads.gen.ts'
export const lentMembersFile = 'apps/web/src/web/lent-members.gen.ts'
/** Every file `tooling/plugin-islands` writes: its writer, its `regen` row and the generated paths read this one list. */
export const pluginIslandFiles = [
  pluginIslandsFile,
  themeDecorationsFile,
  kitSourcesFile,
  askedOperationsFile,
  sideThreadsFile,
  pluginWebApiFile,
  lentMembersFile,
  pageRoutesFile,
  webClientsFile,
] as const
export const surfaceFiles = [
  'apps/cli/src/contributed.gen.ts',
  'apps/cli/src/contributed-syntax.gen.ts',
  'apps/cli/src/contributed-loaders.gen.ts',
  'apps/cli/src/contributed-entries.gen.ts',
  'apps/tui/src/app/screens.gen.ts',
  'apps/cli/src/replaces.gen.ts',
  'apps/cli/src/contributed-help.gen.ts',
  'packages/runtime/src/http-mounts.gen.ts',
] as const
export const cliExposedFile = 'apps/cli/src/exposed/builtin-operations.gen.ts'
/** The pre-boot guard's slice of the exposed snapshot, written beside it so a typed command never loads the whole table. */
export const cliPlacementsFile = 'apps/cli/src/exposed/builtin-placements.gen.ts'
/** What a hand-written command reads of the snapshot to narrow its boot: the boot sets and who contributes to what. */
export const cliBootSetsFile = 'apps/cli/src/exposed/builtin-boot-sets.gen.ts'
export const pluginLoadersFile = 'packages/runtime/src/plugin-loaders.gen.ts'
/** Who takes part in each operation, for the narrow boots of tests (`packages/runtime/src/test-boot.ts`). */
export const testBootIndexFile = 'packages/runtime/src/test-boot-index.gen.json'
export const contractLoadersFile = 'apps/cli/src/contract-loaders.gen.ts'
export const marketplaceFile = 'plugins/plugin-manager/src/marketplace.gen.json'
export const researchIndexFile = 'research/README.md'
export const ciCircleciFile = '.circleci/github-actions-ci.yml'

/** Every path `regen` owns, in generator order (the order land restores them). */
export const generatedPaths: ReadonlyArray<string> = [
  pnpmLockFile,
  sdkOperationsFile,
  ...docsReferenceFiles,
  aliasLevelsFile,
  ...pluginIslandFiles,
  ...surfaceFiles,
  cliExposedFile,
  cliPlacementsFile,
  cliBootSetsFile,
  pluginLoadersFile,
  contractLoadersFile,
  testBootIndexFile,
  marketplaceFile,
  researchIndexFile,
  ciCircleciFile,
]

/** Evidence written by separate commands, not by `regen`. */
const recordedPaths = ['docs/start/quick-start.transcript.txt', 'apps/cli/artifacts/render-parity', 'apps/tui/test/__screens__']

/** The four size-budget files `land` measures and rewrites. */
const sizeBudgetFiles: ReadonlyArray<string> = [
  'apps/web/src/bundle-size.ts',
  'apps/cli/test/thin-import-graph.test.ts',
  'plugins/docklayout/test/bundle-size.ts',
  'packages/sdk/test/browser-bundle-size.test.ts',
]

const captureStampsDir = 'apps/web/artifacts/capture-stamps'
const captureStampsFile = 'apps/web/artifacts/capture-stamps.json'
const capturePattern = /\.(?:png|webp|snap)$/iu
const generatedPatterns = [/(^|\/)generated\//, /\.gen\.[^/]+$/]

const within = (file: string, root: string) => file === root || file.startsWith(`${root}/`)

/** The shared generated-path predicates: one namespace so callers do not each build their own list. */
export class GeneratedPaths {
  /** Only these exact files can change as a result of `regen`. */
  static readonly isRegeneratedPath = (file: string): boolean => generatedPaths.includes(file)

  /** What a generator other than `regen` writes: a `.gen.*` output or a `generated/` folder. */
  static readonly isGeneratedOutputPath = (file: string): boolean =>
    GeneratedPaths.isRegeneratedPath(file) || generatedPatterns.some(pattern => pattern.test(file))

  /** A picture, capture stamp or snapshot main retakes after a push. */
  static readonly isCapturePath = (file: string): boolean => capturePattern.test(file) || file.startsWith(`${captureStampsDir}/`)

  /** Every generated or derived path: the lander restores it, and a landed-copy check ignores its changes. */
  static readonly isGeneratedPath = (file: string): boolean => GeneratedPaths.isGeneratedOutputPath(file) || isDerivedPath(file)

  /** What `isGeneratedPath` rests on, as text: an answer kept on disk names it, so a changed list or pattern drops the answer. */
  static readonly rule = [
    ...generatedPaths,
    ...recordedPaths,
    ...sizeBudgetFiles,
    captureStampsDir,
    captureStampsFile,
    capturePattern,
    ...generatedPatterns,
  ].join('\n')
}

/** Evidence, captures and size budgets: paths a landed copy may fold without changing the candidate's source change. */
const isDerivedPath = (file: string): boolean =>
  recordedPaths.some(root => within(file, root)) || sizeBudgetFiles.includes(file) || GeneratedPaths.isCapturePath(file) || file === captureStampsFile
