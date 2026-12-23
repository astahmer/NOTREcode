import * as NodeServices from '@effect/platform-node/NodeServices'
import { it } from '@effect/vitest'
import { Effect, FileSystem, Path, Schema } from 'effect'
import { expect } from 'vitest'
import { Gates } from '../../land/gates.ts'
import { Check } from '../main.ts'

/**
 * `node --run check` runs the three checks a change needs — typecheck, then lint on the change, then the tests the change
 * reaches — and stops at the first red, because the next check's output is noise when the one before it is broken.
 *
 * The workspace fixture below declares its three steps as package.json scripts, so the tool spawns `node --run typecheck`
 * and friends exactly as it does in this repository, against a script that prints one line and exits with the code the
 * test chose. That is the whole contract: which steps, in what order, whether the run stops, and which code it exits with.
 */

const tool = new URL('../main.ts', import.meta.url).pathname

/** `--json`'s report, decoded rather than asserted: a field the program stops printing fails here by name. */
const Report = Schema.fromJsonString(
  Schema.Struct({
    outcomes: Schema.Array(Schema.Struct({ step: Schema.String, status: Schema.String, exit: Schema.Int })),
  }),
)

/** A step that passes, printing one line nobody mistakes for another step's. */
const green = (label: string) => `console.log(${JSON.stringify(label)})\n`

/** A step that fails: two lines on stderr, and the code the run must exit with. */
const red = (label: string, code: number) =>
  `console.error(${JSON.stringify(label)})\nconsole.error('a second line the summary does not repeat')\nprocess.exitCode = ${code}\n`

type StepName = 'typecheck' | 'lint:changed' | 'test:select' | 'test:remote'

/**
 * A scratch jj workspace whose three steps are fixture scripts, and the tool run inside it: `jj root` is what tells the
 * tool where the workspace's `package.json` is, so the fixture is a real jj workspace and not just a directory.
 */
const scratch = (input: { readonly steps: Readonly<Partial<Record<StepName, string>>>; readonly workers?: boolean }) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem
    const path = yield* Path.Path
    const root = yield* fs.makeTempDirectoryScoped()
    // jj reads `JJ_CONFIG` in place of the user's own files: a scratch workspace never needs this machine's identity.
    const config = path.join(root, 'jj-config.toml')
    yield* fs.writeFileString(config, 'user.name = "Check Changed"\nuser.email = "check-changed@example.invalid"\n')
    // `NOTRECODE_HOME` is a scratch installation: the tool must read the worker list from it, never this machine's own.
    const home = path.join(root, 'installation')
    yield* fs.makeDirectory(home, { recursive: true })
    if (input.workers === true) yield* fs.writeFileString(path.join(home, 'test-workers.json'), '{"workers":[{"name":"w","ssh":"w"}]}\n')
    // `CI` is the local-run opt-in (`Orchestrator.allowsLocal`), and a fleet worker exports it: a fixture that decided the
    // typecheck step's home must say it is not CI, or the case would only prove what the worker's shell exported.
    const env = { JJ_CONFIG: config, NOTRECODE_HOME: home, CI: '' }
    const jj = (args: ReadonlyArray<string>) =>
      Effect.gen(function* () {
        const result = yield* Gates.runCommand({ command: 'jj', args, cwd: root, env, timeout: '20 seconds' })

        expect(result.code, result.stderr).toBe(0)
        return result.stdout.trim()
      })
    yield* jj(['git', 'init'])
    for (const [name, source] of Object.entries(input.steps)) {
      yield* fs.writeFileString(path.join(root, `${name.replace(':', '-')}.ts`), source)
    }
    yield* fs.writeFileString(
      path.join(root, 'package.json'),
      `${JSON.stringify(
        {
          name: 'check-fixture',
          private: true,
          type: 'module',
          scripts: Object.fromEntries(Object.keys(input.steps).map(name => [name, `node ${name.replace(':', '-')}.ts`])),
        },
        null,
        2,
      )}\n`,
    )

    return {
      root,
      run: (...args: ReadonlyArray<string>) => Gates.runCommand({ command: 'node', args: [tool, ...args], cwd: root, env, timeout: '60 seconds' }),
    }
  })

/** The script names the fixture declares: the same three steps, in the order the tool must run them. */
const allSteps = (script: (name: StepName) => string) => ({
  typecheck: script('typecheck'),
  'lint:changed': script('lint:changed'),
  'test:select': script('test:select'),
})

it('runs typecheck, then lint on the change, then the tests a change selects, in that order', () => {
  expect(
    Check.steps({
      scripts: { typecheck: 'node t.ts', 'lint:changed': 'node l.ts', 'test:select': 'node s.ts' },
      changed: [],
      vitest: '/repo/node_modules/.bin/vitest',
      base: 'abc123',
      fleet: false,
    }),
  ).toEqual([
    { name: 'typecheck', command: ['node', '--run', 'typecheck'] },
    { name: 'lint:changed', command: ['node', '--run', 'lint:changed', '--', '--base', 'abc123'] },
    { name: 'tests', command: ['node', '--run', 'test:select', '--', '--run', '--base', 'abc123'] },
  ])
})

it('falls back to vitest over the changed paths when the package declares no `test:select`', () => {
  expect(
    Check.steps({
      scripts: { typecheck: 'node t.ts', 'lint:changed': 'node l.ts' },
      changed: ['packages/x/src/a.ts', 'plugins/y/b.ts'],
      vitest: '/repo/node_modules/.bin/vitest',
      base: '@-',
      fleet: false,
    }),
  ).toEqual([
    { name: 'typecheck', command: ['node', '--run', 'typecheck'] },
    { name: 'lint:changed', command: ['node', '--run', 'lint:changed', '--', '--base', '@-'] },
    { name: 'tests', command: ['/repo/node_modules/.bin/vitest', 'related', 'packages/x/src/a.ts', 'plugins/y/b.ts', '--run'] },
  ])
})

it('skips the fallback when there is no changed path to select a test from', () => {
  const steps = Check.steps({
    scripts: { typecheck: 'node t.ts', 'lint:changed': 'node l.ts' },
    changed: [],
    vitest: '/repo/node_modules/.bin/vitest',
    base: '@-',
    fleet: false,
  })
  expect(steps[2]).toEqual({ name: 'tests', command: [], skip: 'nothing changed, so nothing to select tests from' })
})

it('sends the typecheck step to the fleet on a machine that sends its checks to the fleet, and never calls it skipped', () => {
  const steps = Check.steps({
    scripts: { typecheck: 'node t.ts', 'lint:changed': 'node l.ts', 'test:select': 'node s.ts' },
    changed: [],
    vitest: '/repo/node_modules/.bin/vitest',
    base: 'abc123',
    fleet: true,
  })
  expect(steps[0]).toEqual({ name: 'typecheck', command: ['node', '--run', 'test:remote', '--', 'typecheck'] })
  expect(steps).toHaveLength(3)
})

it.live(
  'stops at the first red: the third step never spawns and the run exits with the code the second step returned',
  () =>
    Effect.gen(function* () {
      const { run } = yield* scratch({
        steps: allSteps(name => (name === 'lint:changed' ? red('one lint error in src/a.ts', 1) : green(`ran ${name}`))),
      })
      const result = yield* run()
      expect(result.stdout).toContain('ok typecheck')
      expect(result.stdout).toContain('red lint:changed: one lint error in src/a.ts')
      expect(result.stdout).not.toContain('ran test:select')
      expect(result.code).toBe(1)
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  60_000,
)

it.live(
  "exits with the red step's own code, not a fixed one",
  () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem
      const path = yield* Path.Path
      // A workspace without `test:select` whose own vitest is a script that prints its argv and exits 2: the fallback's
      // command is proven end to end, and so is the run's exit code, which `node --run` would have collapsed to 1.
      const { root, run } = yield* scratch({ steps: allSteps(name => green(`ran ${name}`)) })
      yield* fs.writeFileString(path.join(root, 'changed.ts'), 'export const changed = 1\n')
      yield* fs.writeFileString(
        path.join(root, 'package.json'),
        `${JSON.stringify({ name: 'check-fixture', private: true, type: 'module', scripts: { typecheck: 'node typecheck.ts', 'lint:changed': 'node lint-changed.ts' } })}\n`,
      )
      const vitest = path.join(root, 'node_modules/.bin/vitest')
      yield* fs.makeDirectory(path.dirname(vitest), { recursive: true })
      yield* fs.writeFileString(vitest, '#!/bin/sh\necho "vitest $@"\nexit 2\n')
      yield* fs.chmod(vitest, 0o755)
      const result = yield* run()
      expect(result.stdout).toContain('vitest related')
      expect(result.stdout).toContain('changed.ts')
      expect(result.stdout).toContain('red tests: vitest related')
      expect(result.code).toBe(2)
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  60_000,
)

it.live(
  'says ok to each of the three steps and exits 0 when all of them pass',
  () =>
    Effect.gen(function* () {
      const { run } = yield* scratch({ steps: allSteps(name => green(`ran ${name}`)) })
      const result = yield* run()
      expect(result.stdout).toMatch(/ok typecheck \d+\.\d s/u)
      expect(result.stdout).toMatch(/ok lint:changed \d+\.\d s/u)
      expect(result.stdout).toMatch(/ok tests \d+\.\d s/u)
      expect(result.code).toBe(0)
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  60_000,
)

it.live(
  'names the package.json it cannot read and what to do about it',
  () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem
      const path = yield* Path.Path
      const { root, run } = yield* scratch({ steps: allSteps(name => green(`ran ${name}`)) })
      yield* fs.writeFileString(path.join(root, 'package.json'), '{ "scripts": ')
      const result = yield* run()
      const printed = `${result.stdout}${result.stderr}`
      expect(printed).toContain('declares no `scripts` this program can read')
      expect(printed).toContain('Run it from the repository it checks')
      expect(printed).not.toContain('ran typecheck')
      expect(result.code).toBe(1)
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  60_000,
)

it.live(
  '--json prints the three outcomes, the steps after a red marked skipped',
  () =>
    Effect.gen(function* () {
      const { run } = yield* scratch({
        steps: allSteps(name => (name === 'lint:changed' ? red('one lint error', 1) : green(`ran ${name}`))),
      })
      const result = yield* run('--json')
      const report = Schema.decodeUnknownSync(Report)(result.stdout)
      expect(report.outcomes.map(outcome => `${outcome.step} ${outcome.status}`)).toEqual(['typecheck ok', 'lint:changed red', 'tests skipped'])
      expect(report.outcomes[1]?.exit).toBe(1)
      expect(result.code).toBe(1)
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  60_000,
)

/**
 * A clone whose `main@origin` is one commit, with the change committed on top and an empty `@`: the shape an agent leaves
 * after `jj commit`. Its lint step prints the arguments it was given and its vitest prints what it was asked to relate.
 */
const stacked = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem
  const path = yield* Path.Path
  const dir = yield* fs.makeTempDirectoryScoped()
  const config = path.join(dir, 'jj-config.toml')
  yield* fs.writeFileString(config, 'user.name = "Check Changed"\nuser.email = "check-changed@example.invalid"\n')
  const env = {
    JJ_CONFIG: config,
    // A scratch installation with no worker list: this machine's own fleet config never decides what the tool runs.
    NOTRECODE_HOME: path.join(dir, 'installation'),
    CI: '',
    GIT_AUTHOR_NAME: 'Check Changed',
    GIT_AUTHOR_EMAIL: 'check-changed@example.invalid',
    GIT_COMMITTER_NAME: 'Check Changed',
    GIT_COMMITTER_EMAIL: 'check-changed@example.invalid',
  }
  const exec = (command: string, args: ReadonlyArray<string>, cwd: string) =>
    Effect.gen(function* () {
      const result = yield* Gates.runCommand({ command, args, cwd, env, timeout: '20 seconds' })

      expect(result.code, result.stderr).toBe(0)
      return result.stdout.trim()
    })
  const origin = path.join(dir, 'origin')
  yield* fs.makeDirectory(origin)
  yield* exec('git', ['init', '-q', '-b', 'main'], origin)
  yield* fs.writeFileString(path.join(origin, 'seed.ts'), 'export const seed = 1\n')
  yield* exec('git', ['add', '.'], origin)
  yield* exec('git', ['commit', '-q', '-m', 'seed'], origin)
  const root = path.join(dir, 'clone')
  yield* exec('jj', ['git', 'clone', origin, root], dir)
  yield* fs.writeFileString(path.join(root, 'typecheck.ts'), green('ran typecheck'))
  yield* fs.writeFileString(path.join(root, 'lint-changed.ts'), "console.log(`lint ${process.argv.slice(2).join(' ')}`)\n")
  yield* fs.writeFileString(
    path.join(root, 'package.json'),
    `${JSON.stringify({ name: 'check-fixture', private: true, type: 'module', scripts: { typecheck: 'node typecheck.ts', 'lint:changed': 'node lint-changed.ts' } })}\n`,
  )
  yield* fs.writeFileString(path.join(root, 'work.ts'), 'export const work = 1\n')
  const vitest = path.join(root, 'node_modules/.bin/vitest')
  yield* fs.makeDirectory(path.dirname(vitest), { recursive: true })
  yield* fs.writeFileString(vitest, '#!/bin/sh\necho "vitest $@"\n')
  yield* fs.chmod(vitest, 0o755)
  yield* fs.writeFileString(path.join(root, '.gitignore'), 'node_modules/\n')
  yield* exec('jj', ['commit', '-m', 'work'], root)
  const main = yield* exec('jj', ['log', '-r', 'main@origin', '--no-graph', '-T', 'commit_id'], root)

  return {
    main,
    run: (...args: ReadonlyArray<string>) => Gates.runCommand({ command: 'node', args: [tool, ...args], cwd: root, env, timeout: '60 seconds' }),
  }
})

it.live(
  'reads the whole stack since main@origin, so an empty `@` on top of committed work still lints and tests that work',
  () =>
    Effect.gen(function* () {
      const { main, run } = yield* stacked
      const result = yield* run()
      expect(result.stdout).toContain(`lint --base ${main}`)
      expect(result.stdout).toMatch(/vitest related .*work\.ts/u)
      expect(result.stdout).not.toContain('seed.ts')
      expect(result.code, result.stderr).toBe(0)
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  60_000,
)

it.live(
  '--working-copy reads `@` alone, which is empty here, so the fallback has nothing to relate',
  () =>
    Effect.gen(function* () {
      const { run } = yield* stacked
      const result = yield* run('--working-copy')
      expect(result.stdout).toContain('lint --base @-')
      expect(result.stdout).toContain('skip tests: nothing changed, so nothing to select tests from')
      expect(result.code, result.stderr).toBe(0)
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  60_000,
)

it.live(
  'runs the fleet typecheck step, not a local one, on a machine whose worker list is configured',
  () =>
    Effect.gen(function* () {
      const { run } = yield* scratch({
        steps: {
          typecheck: green('ran the local typecheck'),
          'test:remote': green('ran test:remote'),
          'lint:changed': green('ran lint:changed'),
          'test:select': green('ran test:select'),
        },
        workers: true,
      })
      const result = yield* run()
      expect(result.stdout).toContain('ran test:remote')
      expect(result.stdout).not.toContain('ran the local typecheck')
      expect(result.stdout).toMatch(/ok typecheck \d+\.\d s/u)
      expect(result.code, result.stderr).toBe(0)
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  60_000,
)
