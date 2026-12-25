import { generatedPaths } from '../regen/generated.ts'

/**
 * The cacheable tasks: a command, the repository roots it reads, and the environment variables that change what it
 * does. Every file at the top of the repository (lockfile, configs, `package.json`) is an input of every task, so roots
 * name directories only. A task that reads outside its roots is a wrong cache hit waiting to happen: a root list errs on
 * the wide side.
 */

export interface Task {
  readonly name: string
  readonly command: ReadonlyArray<string>
  readonly roots: ReadonlyArray<string>
  readonly env: ReadonlyArray<string>
}

/** What the lint passes read (the land tool's `codeTrees`, plus the configs under `tooling`). */
const codeTrees = ['deploy', 'docs/src', 'docs/test', 'docs/guide', 'plugins', 'apps', 'packages', 'poc', 'verification', 'tooling', 'patches']

/** Environment every Node task sees: a different value can change a check's verdict. */
const nodeEnv = ['NODE_OPTIONS', 'NODE_ENV', 'TZ']

export const tasks: ReadonlyArray<Task> = [
  // `typecheck` is not a whole-tree task: it is keyed per package and per unit (see `packages.ts` and `runTypecheck`),
  // so one plugin's change does not rerun the whole repository's typecheck.
  { name: 'lint', command: ['node', '--run', 'lint'], roots: codeTrees, env: nodeEnv },
  {
    // What `oxfmt --check` formats; the top-level files (README.md, AGENTS.md, .oxfmtrc.json) are inputs of every task.
    name: 'fmt-check',
    command: ['node', '--run', 'fmt:check'],
    roots: ['packages', 'plugins', 'apps', 'verification', 'poc', 'tooling', 'plans', 'deploy'],
    env: nodeEnv,
  },
  {
    // The roots of every generator's inputs: the research notes and the workflow CircleCI's copy is made from included,
    // and every folder a page of the docs links into, since a deleted target is a dead link.
    name: 'regen-check',
    command: ['node', '--run', 'regen', '--', '--check'],
    roots: [
      'packages',
      'apps',
      'plugins',
      'docs',
      'verification',
      'tooling',
      'research',
      '.github',
      'plans',
      'poc',
      'deploy',
      'packs',
      '.notrecode',
      ...generatedPaths,
    ],
    env: nodeEnv,
  },
]

/** What only the harness reads: where results live, whether to trace, which worker slot a fleet run holds. */
const harnessEnv = ['NOTRECODE_CACHE_', 'NOTRECODE_TRACE_', 'NOTRECODE_TEST_REMOTE_', 'NOTRECODE_ACCEPTANCE_RUN']

/** Whether a variable is removed from a keyed run: a run cannot depend on what it never saw. */
export const harnessOnly = (name: string) => harnessEnv.some(prefix => name.startsWith(prefix))

/** Node formats numbers, dates and sorted names by these. */
const isLocale = (name: string) => name === 'LANG' || name === 'LANGUAGE' || name.startsWith('LC_')

/** `NOTRECODE_*` variables switch features on in tests; the rest change Node itself. */
export const vitestEnv = (environment: Readonly<Record<string, string | undefined>>) =>
  Object.keys(environment)
    .filter(name => (name.startsWith('NOTRECODE_') || nodeEnv.includes(name) || isLocale(name) || name === 'CI') && !harnessOnly(name))
    .sort()
