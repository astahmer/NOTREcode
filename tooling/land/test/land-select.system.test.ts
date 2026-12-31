import * as NodeServices from '@effect/platform-node/NodeServices'
import { assert, describe, it } from '@effect/vitest'
import { Effect, FileSystem, Path, Stream } from 'effect'
import { type PlatformError } from 'effect'
import { ChildProcess, ChildProcessSpawner } from 'effect/process'
import { type GateOutcome, Gates, GatesFailed } from '../gates.ts'
import type { LandSelection } from '../selection.ts'

/**
 * The affected unit gate against the checks selector, on a real scratch `jj` repository: a green base whose Vitest
 * record is written by a real run of the fixture's own `unit` project, two commits on top of it, and the checkout left
 * as the empty child of the tip — the shape `node --run land` leaves behind before it runs the tests.
 *
 * The fixture is a real checkout, not a stand-in: `package.json` names a `test:select` script (the only thing that says
 * "this is a NOTREcode checkout"), `vitest.config.ts` pins the record's cache directory, and `node_modules/vitest` is the
 * install the suite itself runs on, so `vitest list`, `vitest related` and the selection all execute the real thing.
 *
 * A test here spawns jj and a handful of short `vitest` runs on three-file fixture: 120 s leaves room on a loaded
 * machine, a healthy run takes 5–10 s.
 */
const timeout = 120_000

/** The checkout the suite runs from: the `vitest` these fixtures borrow, and the one the record belongs to. */
const install = Effect.gen(function* () {
  const path = yield* Path.Path

  return path.resolve(import.meta.dirname, '../../..')
})

const exec = (input: { readonly command: string; readonly args: ReadonlyArray<string>; readonly cwd: string; readonly env: Record<string, string> }) =>
  Effect.scoped(
    Effect.gen(function* () {
      const spawner = yield* ChildProcessSpawner.ChildProcessSpawner
      const handle = yield* spawner.spawn(ChildProcess.make(input.command, [...input.args], { cwd: input.cwd, env: input.env, extendEnv: true }))
      const [exitCode, output] = yield* Effect.all([handle.exitCode, Stream.mkString(Stream.decodeText(handle.all))], {
        concurrency: 'unbounded',
      })

      return { exitCode: Number(exitCode), output }
    }),
  )

const run = (
  input: { readonly command: string; readonly cwd: string; readonly env: Record<string, string>; readonly args: ReadonlyArray<string> },
  label: string,
) =>
  Effect.flatMap(exec({ command: input.command, args: input.args, cwd: input.cwd, env: input.env }), result =>
    result.exitCode === 0 ? Effect.succeed(result.output) : Effect.die(new Error(`${label} exited ${result.exitCode}: ${result.output}`)),
  )

/** One test file: the imports it loads and the one assertion it makes, so a recorded map has an edge to find. */
const unitFile = (subject: string, value: number): string =>
  [
    "import { expect, test } from 'vitest'",
    `import { ${subject} } from './${subject}.ts'`,
    '',
    `test('${subject} is what it says', () => {`,
    `  expect(${subject}).toBe(${value})`,
    '})',
    '',
  ].join('\n')

/**
 * The green base of every fixture: a manifest naming the selector (the one thing that says "NOTREcode checkout"), the
 * record's cache directory, and three real `unit` files — `other.test.ts` imports nothing, so no commit of the stack can
 * select it, which is what proves a run was narrowed or not.
 */
const baseFiles = (): ReadonlyArray<readonly [string, string]> => [
  ['.gitignore', 'node_modules/\n'],
  [
    'package.json',
    `${JSON.stringify(
      { name: 'land-select-fixture', version: '0.0.0', private: true, type: 'module', scripts: { 'test:select': 'node tooling/test-select/main.ts' } },
      null,
      2,
    )}\n`,
  ],
  ['vitest.config.ts', "export default { cacheDir: 'node_modules/.vitest', test: { projects: [{ test: { name: 'unit', include: ['**/*.test.ts'] } }] } }\n"],
  ['src/app.ts', 'export const app = 1\n'],
  ['src/app.test.ts', unitFile('app', 1)],
  ['src/util.ts', 'export const util = 1\n'],
  ['src/util.test.ts', unitFile('util', 1)],
  ['src/other.test.ts', "import { expect, test } from 'vitest'\n\ntest('a file no change in the stack touches', () => {\n  expect(1).toBe(1)\n})\n"],
]

interface Commit {
  readonly message: string
  readonly files: Record<string, string>
}

interface Stack {
  readonly repo: string
  /** The green base's commit id: the revision the selection reads the stack against. */
  readonly base: string
  /** The tip's commit id. */
  readonly tip: string
  /** Every path the stack changed, as `jj diff --name-only` prints them from the base. */
  readonly changed: ReadonlyArray<string>
  readonly jj: (cwd: string, args: ReadonlyArray<string>) => Effect.Effect<string, PlatformError.PlatformError, ChildProcessSpawner.ChildProcessSpawner>
  readonly git: (cwd: string, args: ReadonlyArray<string>) => Effect.Effect<string, PlatformError.PlatformError, ChildProcessSpawner.ChildProcessSpawner>
}

/**
 * A colocated jj repository holding a green base, the record that base's own Vitest run wrote, then `commits` on top of
 * it, with `@` an empty child of the tip. `cold` leaves the base without a record, the state of a fresh checkout.
 */
const stack = (input: { readonly commits: ReadonlyArray<Commit>; readonly cold?: boolean | undefined }) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem
    const path = yield* Path.Path
    const root = yield* fs.makeTempDirectoryScoped()
    const repo = path.join(root, 'repo')
    const configFile = path.join(root, 'jj.toml')
    yield* fs.writeFileString(configFile, '[user]\nname = "Land Test"\nemail = "land@example.invalid"\n')
    const env = { JJ_CONFIG: configFile }
    const jj = (cwd: string, args: ReadonlyArray<string>) =>
      run({ command: 'jj', args: ['--no-pager', '--color', 'never', '-R', cwd, ...args], cwd, env }, `jj ${args.join(' ')}`)
    const git = (cwd: string, args: ReadonlyArray<string>) => run({ command: 'git', args: ['-C', cwd, ...args], cwd, env }, `git ${args.join(' ')}`)
    yield* fs.makeDirectory(path.join(repo, 'src'), { recursive: true })
    for (const [name, content] of new Map(baseFiles())) {
      yield* fs.makeDirectory(path.dirname(path.join(repo, name)), { recursive: true })
      yield* fs.writeFileString(path.join(repo, name), content)
    }
    // The install the suite runs on: one real `vitest`, and the bin `pnpm exec` finds, so every run in the fixture is a
    // real Vitest run over the fixture's own three files.
    const installed = yield* install
    yield* fs.makeDirectory(path.join(repo, 'node_modules/.bin'), { recursive: true })
    yield* fs.symlink(path.join(installed, 'node_modules/vitest'), path.join(repo, 'node_modules/vitest'))
    yield* fs.symlink('../vitest/vitest.mjs', path.join(repo, 'node_modules/.bin/vitest'))
    // Under `-R` needs an existing repository: this one call creates it, then every call is pinned.
    yield* run({ command: 'jj', args: ['--no-pager', '--color', 'never', 'git', 'init', '--colocate', repo], cwd: root, env }, 'jj git init')
    yield* jj(repo, ['describe', '-m', 'chore: base'])
    // A green base's map: the record is what a real run of these files writes, not a fixture this test invented.
    if (input.cold !== true) {
      yield* run(
        {
          command: 'pnpm',
          args: ['exec', 'vitest', 'run', '--project', 'unit', '--experimental.recordDependencies'],
          cwd: repo,
          env: {},
        },
        'record the green base',
      )
    }
    const base = (yield* jj(repo, ['log', '-r', '@', '--no-graph', '-T', 'commit_id'])).trim()
    for (const commit of input.commits) {
      yield* jj(repo, ['new', '-m', commit.message])
      for (const [name, content] of Object.entries(commit.files)) yield* fs.writeFileString(path.join(repo, name), content)
    }
    // Every `jj new` above moved `@` onto the commit it described, so `@` is the tip.
    const tip = (yield* jj(repo, ['log', '-r', '@', '--no-graph', '-T', 'commit_id'])).trim()
    // What `node --run land` leaves behind: the checkout is the empty child of the tip.
    yield* jj(repo, ['new'])
    const changed = (yield* jj(repo, ['diff', '--name-only', '--from', base]))
      .split('\n')
      .map(name => name.trim())
      .filter(name => name !== '')

    return { repo, base, tip, changed, jj, git } satisfies Stack
  })

/** The unit half only: the fixture has no system project, and this order touches nothing else. */
const selection: LandSelection = { projects: ['unit'], alwaysRun: [], heavy: 'ci', notice: '' }

const tests = (repository: Stack, files: ReadonlyArray<string>, env?: Record<string, string>) =>
  Gates.runTests({
    cwd: repository.repo,
    env,
    files,
    changedFiles: repository.changed,
    acceptFlaky: false,
    selection,
    budgetRange: { base: repository.base, tip: repository.tip },
  })

const outcomeNamed = (outcomes: ReadonlyArray<GateOutcome>, name: string) => outcomes.find(outcome => outcome.name === name)

describe('land unit selection', () => {
  it.live(
    'the affected gate runs what checks.select selected, not what vitest related guesses',
    () =>
      Effect.gen(function* () {
        const repository = yield* stack({
          commits: [
            {
              message: 'feat: app reads two',
              files: {
                'src/app.ts': 'export const app = 2\n',
                'src/app.test.ts': [
                  unitFile('app', 2),
                  "test('receives the supplied timeout scale', () => expect(process.env.NOTRECODE_TIMEOUT_SCALE).toBe('3'))",
                  '',
                ].join('\n'),
              },
            },
            {
              message: 'feat: util reads two',
              files: {
                'src/util.ts': 'export const util = 2\n',
                'src/util.test.ts': unitFile('util', 2),
              },
            },
          ],
        })
        const outcome = yield* tests(repository, [], { NOTRECODE_TIMEOUT_SCALE: '3' })
        const affected = outcomeNamed(outcome.outcomes, 'affected')
        assert.isDefined(affected)
        assert.isTrue(affected.ok, affected.detail)
        // The receipt says which selector answered, and it is not the guess: two files it recorded, and the base it read.
        assert.match(affected.detail, /checks\.select/u)
        assert.match(affected.detail, /2 file\(s\) selected by checks\.select/u)
        assert.notMatch(affected.detail, /vitest related/u)
        // Every unit file the batch ran and the two the selection ran: nothing is left unrun.
        const batch = outcomeNamed(outcome.outcomes, 'tests')
        assert.isDefined(batch)
        assert.isTrue(batch.ok, batch.detail)
      }).pipe(Effect.provide(NodeServices.layer)),
    timeout,
  )

  it.live(
    'a regression in the lower commit fails the land and names that commit’s test',
    () =>
      Effect.gen(function* () {
        const repository = yield* stack({
          commits: [
            // The regression: the module the test asserts about, changed, and the test left alone.
            { message: 'feat: app reads two', files: { 'src/app.ts': 'export const app = 2\n' } },
            // An unrelated, healthy commit on top: the stack's tip alone says nothing about the broken file.
            {
              message: 'feat: util reads two',
              files: {
                'src/util.ts': 'export const util = 2\n',
                'src/util.test.ts': unitFile('util', 2),
              },
            },
          ],
        })
        const refused = yield* Effect.flip(tests(repository, []))
        assert.instanceOf(refused, GatesFailed, 'a failing test is a red land')
        const spelled = refused.failures.join('\n')
        assert.match(spelled, /src\/app\.test\.ts/u)
        assert.match(spelled, /app is what it says/u)
        // The file no change in the stack touches was not run, so it cannot be what failed.
        assert.notMatch(spelled, /other\.test\.ts/u)
      }).pipe(Effect.provide(NodeServices.layer)),
    timeout,
  )

  it.live(
    'a checkout with no record runs every unit file and says why',
    () =>
      Effect.gen(function* () {
        const repository = yield* stack({
          cold: true,
          commits: [
            {
              message: 'feat: app reads two',
              files: {
                'src/app.ts': 'export const app = 2\n',
                'src/app.test.ts': unitFile('app', 2),
              },
            },
          ],
        })
        const outcome = yield* tests(repository, [])
        const affected = outcomeNamed(outcome.outcomes, 'affected')
        assert.isDefined(affected)
        assert.isTrue(affected.ok, affected.detail)
        // A cold map is `Full`, and `Full` is what the receipt explains — never a silent related run.
        assert.match(affected.detail, /checks\.select/u)
        assert.match(affected.detail, /no-record/u)
        assert.match(affected.detail, /3 file\(s\)/u)
      }).pipe(Effect.provide(NodeServices.layer)),
    timeout,
  )

  it.live(
    'an empty selection skips the affected run instead of starting an unfiltered one',
    () =>
      Effect.gen(function* () {
        const repository = yield* stack({
          commits: [
            {
              message: 'feat: app reads two',
              files: {
                'src/app.ts': 'export const app = 2\n',
                'src/app.test.ts': unitFile('app', 2),
              },
            },
          ],
        })
        // The lead typed the one file the selection would name: the batch already runs it, so the affected run has nothing
        // left to add and must start no child at all.
        const outcome = yield* tests(repository, ['src/app.test.ts'])
        const affected = outcomeNamed(outcome.outcomes, 'affected')
        assert.isDefined(affected)
        assert.isTrue(affected.ok)
        assert.match(affected.detail, /checks\.select/u)
        assert.match(affected.detail, /skipped/u)
        // No child ran: the skip reports no time at all, where every real run reports its own.
        assert.strictEqual(affected.millis, 0)
      }).pipe(Effect.provide(NodeServices.layer)),
    timeout,
  )

  it.live(
    'a base that moved during the gates runs every unit file again, not the files the move touched',
    () =>
      Effect.gen(function* () {
        const repository = yield* stack({
          commits: [
            {
              message: 'feat: app reads two',
              files: {
                'src/app.ts': 'export const app = 2\n',
                'src/app.test.ts': unitFile('app', 2),
              },
            },
          ],
        })
        const declared = Gates.gateList({ regen: true, budgetRange: { base: repository.base, tip: repository.tip } })
        const previous = declared.map(gate => ({ name: gate.name, ok: true, millis: 1_000, detail: '' }))
        // A moved path no gate reads: the recheck runs the tests alone, which is what this fixture can carry.
        const outcome = yield* Gates.runAgain({
          cwd: repository.repo,
          files: [],
          changedFiles: repository.changed,
          acceptFlaky: false,
          selection,
          budgetRange: { base: repository.base, tip: repository.tip },
          regen: true,
          previous,
          movedPaths: ['.agents/skills/verify-notrecode/references/workflow.md'],
        })
        const affected = outcomeNamed(outcome.outcomes, 'affected')
        assert.isDefined(affected)
        assert.isTrue(affected.ok, affected.detail)
        // The moved base invalidates the record's answer, so the recheck is the whole `unit` project — all three files,
        // not the one the stack's diff selects.
        assert.match(affected.detail, /every unit file/u)
        assert.match(affected.detail, /base moved/u)
        assert.match(affected.detail, /3 file\(s\)/u)
      }).pipe(Effect.provide(NodeServices.layer)),
    timeout,
  )
})
