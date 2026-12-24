import * as NodeServices from '@effect/platform-node/NodeServices'
import { afterAll, beforeAll, describe, it } from '@effect/vitest'
import { Duration, Effect, FileSystem, Option, Path, Schema, Stream } from 'effect'
import { ChildProcess, ChildProcessSpawner } from 'effect/process'
import { expect } from 'vitest'
import { Selection } from '../../../plugins/project-checks/src/contracts.ts'

/**
 * `tooling/test-select/main.ts` — the entry `node --run test:select` runs — in a Git checkout that is not this one.
 *
 * Two things only the entry can prove: a change that selects no file starts no Vitest at all (an empty file list used to
 * become "run everything", which is the one answer a changed-check command must never give by accident), and a name with
 * a space in it is a whole path, not two fields of one status line. The fixture is a real Git checkout, a real `unit`
 * project with a real record from a real Vitest run, and a test file whose body writes a marker: whether a test ran is
 * read from the marker, never from timing.
 *
 * The entry is copied into the fixture, because it resolves the root from `import.meta.dirname`: a symlink would resolve
 * back to this checkout, and the answer would be about the wrong change.
 */

const repo = new URL('../../../', import.meta.url).pathname

interface CommandResult {
  readonly code: number
  readonly stdout: string
  readonly stderr: string
  readonly timedOut: boolean
}

/** One child process, bounded by a timeout; a timeout kills it and reports `timedOut`, never a code of 0. */
const run = (input: {
  readonly command: string
  readonly args: ReadonlyArray<string>
  readonly cwd: string
  readonly env?: Record<string, string | undefined> | undefined
  readonly timeout: Duration.Input
}) =>
  Effect.scoped(
    Effect.gen(function* () {
      const spawner = yield* ChildProcessSpawner.ChildProcessSpawner
      const handle = yield* spawner.spawn(ChildProcess.make(input.command, [...input.args], { cwd: input.cwd, env: input.env, extendEnv: true }))
      const finished = yield* Effect.all(
        [handle.exitCode, Stream.mkString(Stream.decodeText(handle.stdout)), Stream.mkString(Stream.decodeText(handle.stderr))],
        { concurrency: 'unbounded' },
      ).pipe(Effect.timeoutOption(input.timeout))
      return yield* Option.match(finished, {
        onNone: (): Effect.Effect<CommandResult> => Effect.succeed({ code: -1, stdout: '', stderr: '', timedOut: true }),
        onSome: ([code, stdout, stderr]) => Effect.succeed({ code: Number(code), stdout, stderr, timedOut: false }),
      })
    }),
  )

const manifest = `${JSON.stringify({ name: 'test-select-run-fixture', private: true, type: 'module' }, undefined, 2)}\n`

/** One `unit` project whose record lands inside the fixture: the same switch `vitest.config.ts` of this checkout sets. */
const config = `import { defineConfig } from 'vitest/config'\n\nexport default defineConfig({\n  cacheDir: 'node_modules/.vitest',\n  test: { experimental: { recordDependencies: true }, projects: [{ test: { name: 'unit', include: ['**/*.test.ts'] } }] },\n})\n`

/**
 * A test file that reads the CLI's contribution table and imports no plugin command — the shape of
 * `apps/cli/test/contract.test.ts` when a plugin adds `notre fleet drain` (the fixture names it `w1.test.ts`, the table
 * reader that is no tree guard, so only the table rule can select it): `cliTree` and `commandTable` reach the
 * contributed commands through generated indexes and dynamic imports, so the record has no edge to a plugin's
 * `src/cli/*.ts` and an import graph can never select this file for that change.
 */
const tableReadingTest = [`import { expect, it } from 'vitest'`, '', `it('contract', () => {`, `  expect('a command').toBe('a command')`, `})`, ''].join('\n')

/** A unit test file that loads a plugin command directly, so the record names the plugin source the change modifies. */
const pluginTest = (command: string) =>
  [
    `import { expect, it } from 'vitest'`,
    `import { ${command} } from '../src/cli/${command}.ts'`,
    '',
    `it('${command}', () => {`,
    `  expect(${command}()).toBeGreaterThan(0)`,
    `})`,
    '',
  ].join('\n')

/** A unit test file that reads one name of `pair.ts`. */
const pairTest = (name: string) =>
  [
    `import { expect, it } from 'vitest'`,
    `import { ${name} } from './pair.ts'`,
    '',
    `it('${name}', () => {`,
    `  expect(${name}()).toBeGreaterThan(0)`,
    `})`,
    '',
  ].join('\n')

const moduleFile = (name: string, value: number) => `export const ${name} = (): number => ${value}\n`

/**
 * The one unit test file, and the module `imports` names: its body writes a marker file, so a case can tell whether the
 * run started it without reading a duration. The read goes through the Effect filesystem — no `node:` import, in a
 * string fixture or anywhere else.
 */
const markedTest = (imports: ReadonlyArray<string>) =>
  [
    `import * as NodeServices from '@effect/platform-node/NodeServices'`,
    `import { Effect, FileSystem } from 'effect'`,
    `import { expect, it } from 'vitest'`,
    `import { a } from './a.ts'`,
    ...imports.map(name => `import { ${name} } from './${name}.ts'`),
    '',
    `it('a', async () => {`,
    `  await Effect.runPromise(`,
    `    Effect.gen(function* () {`,
    `      const fs = yield* FileSystem.FileSystem`,
    `      yield* fs.writeFileString(new URL('./executed.marker', import.meta.url).pathname, 'ran\\n')`,
    `    }).pipe(Effect.provide(NodeServices.layer)),`,
    `  )`,
    `  expect(a()).toBeGreaterThan(0)`,
    ...imports.map(name => `  expect(${name}()).toBeGreaterThan(0)`),
    `})`,
    '',
  ].join('\n')

const build = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem
  const path = yield* Path.Path
  const root = yield* fs.makeTempDirectory({ prefix: 'test-select-run-' })
  const write = (relative: string, contents: string) =>
    Effect.gen(function* () {
      const target = path.join(root, relative)
      yield* fs.makeDirectory(path.dirname(target), { recursive: true })
      yield* fs.writeFileString(target, contents)
    })
  const copy = (relative: string) =>
    Effect.gen(function* () {
      const target = path.join(root, relative)
      yield* fs.makeDirectory(path.dirname(target), { recursive: true })
      yield* fs.copyFile(path.join(repo, relative), target)
    })
  // The entry and every module it reaches through a relative import, copied so that its own path resolves to this
  // fixture's root. Walked rather than listed: a hand list went stale the day `test-select.ts` gained a module.
  const pending = ['tooling/test-select/main.ts', 'tooling/test-select/t.ts', 'tooling/vitest/load-reporter.ts']
  const copied = new Set<string>()
  for (let relative = pending.pop(); relative !== undefined; relative = pending.pop()) {
    if (copied.has(relative)) continue
    copied.add(relative)
    yield* copy(relative)
    const source = yield* fs.readFileString(path.join(repo, relative))
    for (const match of source.matchAll(/from '(\.\.?\/[^']+\.ts)'/g)) {
      pending.push(path.relative(repo, path.resolve(repo, path.dirname(relative), match[1] ?? '')))
    }
  }
  yield* write('.gitignore', 'node_modules/\nexecuted.marker\n')
  yield* write('package.json', manifest)
  yield* write('vitest.config.ts', config)
  yield* write('a.ts', moduleFile('a', 3))
  // Committed, and imported by nothing until a case edits the test file to import it: a module only a new run traverses.
  yield* write('g.ts', moduleFile('g', 7))
  yield* write('a.test.ts', markedTest([]))
  // A plugin command, the test that imports it, and a test file that reads the contribution table without importing any
  // command: the record names the plugin source from the first, never from the second.
  yield* write('plugins/fleet/src/cli/fleet.ts', moduleFile('fleet', 5))
  yield* write('plugins/fleet/test/fleet.test.ts', pluginTest('fleet'))
  yield* write('apps/cli/test/w1.test.ts', tableReadingTest)
  // Two names in one module, and one test file for each.
  yield* write('pair.ts', `${moduleFile('first', 1)}${moduleFile('second', 2)}`)
  yield* write('first.test.ts', pairTest('first'))
  yield* write('second.test.ts', pairTest('second'))
  // The workspace's installed links: the fixture resolves vitest and every package the entry imports through this
  // checkout's `node_modules`, so the copy behaves like an installation and not like a mock.
  yield* fs.makeDirectory(path.join(root, 'node_modules'), { recursive: true })
  for (const name of ['vitest', 'effect', 'oxc-parser', '@effect', '@notrecode']) {
    yield* fs.symlink(path.join(repo, 'node_modules', name), path.join(root, 'node_modules', name))
  }
  const identity = ['-c', 'user.name=Test Select', '-c', 'user.email=test-select@example.invalid']
  const git = (args: ReadonlyArray<string>) =>
    Effect.gen(function* () {
      const result = yield* run({ command: 'git', args, cwd: root, timeout: '60 seconds' })
      expect(result.code, `git ${args.join(' ')}: ${result.stdout}${result.stderr}`).toBe(0)
    })
  yield* git(['init'])
  yield* git([...identity, 'add', '-A'])
  yield* git([...identity, 'commit', '-m', 'base'])

  const marker = path.join(root, 'executed.marker')
  // The `unit` project, all of it: the recording run that writes the map the entry reads back.
  const record = Effect.gen(function* () {
    const result = yield* run({
      command: 'node',
      args: [path.join(repo, 'node_modules/vitest/vitest.mjs'), 'run', '--project', 'unit'],
      cwd: root,
      env: { CI: '1', NO_COLOR: '1' },
      timeout: '120 seconds',
    })
    expect(result.code, `the recording run: ${result.stdout}${result.stderr}`).toBe(0)
    // The recording run executes the test file, so the marker is the case's own evidence, not the record's.
    yield* Effect.ignore(fs.remove(marker))
  })
  /** The entry itself, spawned the way `node --run test:select` spawns it, and answering with its exit code. */
  const entry = (args: ReadonlyArray<string> = []) =>
    run({
      command: 'node',
      args: [path.join(root, 'tooling/test-select/main.ts'), ...args],
      cwd: root,
      env: { CI: '1', NO_COLOR: '1' },
      timeout: '120 seconds',
    })
  /** The map a lander would hold, made from this fixture's own record: `t` copies it from `NOTRECODE_TEST_MAP`. */
  const map = path.join(root, 'node_modules/.fleet-map')
  const publish = Effect.gen(function* () {
    yield* fs.remove(path.join(root, 'node_modules/.vitest'), { recursive: true, force: true })
    yield* record
    yield* fs.makeDirectory(map, { recursive: true })
    const recorded = path.join(root, 'node_modules/.vitest/vitest')
    for (const folder of yield* fs.readDirectory(recorded))
      yield* Effect.ignore(fs.copyFile(path.join(recorded, folder, 'dependencies.json'), path.join(map, 'dependencies.json')))
    // A row for every recorded file, as main-check writes them: a file whose reads are unknown is picked for any edit.
    const { projects } = yield* Schema.decodeUnknownEffect(Schema.fromJsonString(Recorded))(yield* fs.readFileString(path.join(map, 'dependencies.json')))
    const reads = Object.fromEntries(Object.keys(projects['unit']?.files ?? {}).map(file => [file, { read: [], listed: [], probed: [] }]))
    expect(Object.keys(reads)).toHaveLength(5)
    yield* fs.writeFileString(path.join(map, 'reads.json'), JSON.stringify({ version: 1, files: reads }))
    yield* fs.writeFileString(path.join(map, 'sha'), `${'a'.repeat(40)}\n`)
    yield* forget
  })
  /** The checkout as a fresh workspace has it: no record of any run, and no map fetched yet. */
  const forget = fs.remove(path.join(root, 'node_modules/.vitest'), { recursive: true, force: true })
  /** `node --run t`, spawned as the script spawns it, with the map `from` names. */
  const t = (args: ReadonlyArray<string>, from: string = map) =>
    run({
      command: 'node',
      args: [path.join(root, 'tooling/test-select/t.ts'), ...args],
      cwd: root,
      // Vitest here is the claim: a machine with fleet workers would send the fixture to them.
      env: { CI: '1', NO_COLOR: '1', NOTRECODE_TEST_MAP: from, NOTRECODE_TEST_REMOTE_ALLOW_LOCAL: '1' },
      timeout: '120 seconds',
    })
  return { root, path: (relative: string) => path.join(root, relative), write, record, entry, marker, publish, forget, t }
})

/** The scratch Git checkout this file shares: `write` one fixture file, `record` the runtime map, `entry` the command. */
type Fixture = Effect.Success<typeof build>

let fixture: Fixture

beforeAll(
  () =>
    Effect.runPromise(build.pipe(Effect.provide(NodeServices.layer))).then(built => {
      fixture = built
    }),
  60_000,
)

afterAll(() =>
  Effect.runPromise(
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem
      yield* Effect.ignore(fs.remove(fixture.root, { recursive: true, force: true }))
    }).pipe(Effect.provide(NodeServices.layer)),
  ),
)

/** The entry's `--json` answer, decoded by the contract it prints: the `Selection`, and nothing around it. */
const selected = Effect.gen(function* () {
  const answer = yield* fixture.entry(['--json'])
  expect(answer.code, `the entry: ${answer.stdout}${answer.stderr}`).toBe(0)
  const decoded = yield* Effect.option(Schema.decodeUnknownEffect(Schema.fromJsonString(Selection))(answer.stdout.trim()))

  expect(Option.isSome(decoded), `the entry printed: ${answer.stdout}`).toBe(true)
  return Option.getOrThrow(decoded)
})

/** The record file itself, as `test-select.ts` reads it: one project's modules and what each test file loaded. */
const Recorded = Schema.Struct({
  projects: Schema.Record(
    Schema.String,
    Schema.Struct({
      modules: Schema.optionalKey(Schema.Array(Schema.String)),
      files: Schema.optionalKey(Schema.Record(Schema.String, Schema.Struct({ deps: Schema.Array(Schema.Number) }))),
    }),
  ),
})

/** Every module any record in the fixture says `file` loaded, merged across the record file of every run. */
const loadedBy = (file: string) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem
    const path = yield* Path.Path
    const directory = path.join(fixture.root, 'node_modules/.vitest/vitest')
    const entries = Option.getOrElse(yield* Effect.option(fs.readDirectory(directory)), () => [])
    const loaded = new Set<string>()
    for (const entry of entries) {
      const text = yield* Effect.option(fs.readFileString(path.join(directory, entry, 'dependencies.json')))
      if (Option.isNone(text)) continue
      const decoded = yield* Effect.option(Schema.decodeUnknownEffect(Schema.fromJsonString(Recorded))(text.value))
      if (Option.isNone(decoded)) continue
      const project = decoded.value.projects.unit
      if (project === undefined) continue
      const modules = project.modules ?? []
      for (const index of project.files?.[file]?.deps ?? []) {
        const module = modules[index]
        if (module !== undefined) loaded.add(module)
      }
    }

    return loaded
  })

describe('node --run test:select', () => {
  it.live(
    'names an untracked file whose name contains a space as an addition, then answers the clean tree with nothing',
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem
        yield* fixture.record
        // Data no reader rule marks (a `.md` note goes to its readers): an addition only the whole project answers for.
        yield* fixture.write('notes and data.csv', 'one\n')
        // A name with a space is one path: read as fields of a status line it would be dropped, and the change would read
        // as "nothing to run".
        expect(yield* selected).toStrictEqual({ _tag: 'Full', reason: 'added', paths: ['notes and data.csv'] })
        yield* fs.remove(fixture.path('notes and data.csv'))
        expect(yield* selected, 'the tree the base commits').toStrictEqual({ _tag: 'Selected', files: [], recorded: 0, unrecorded: [], why: {} })
      }).pipe(
        // The cases share one checkout: a failed assertion must not leave the addition for the next case to answer.
        Effect.ensuring(
          Effect.gen(function* () {
            const fs = yield* FileSystem.FileSystem
            yield* Effect.ignore(fs.remove(fixture.path('notes and data.csv'), { force: true }))
          }),
        ),
        Effect.provide(NodeServices.layer),
      ),
    180_000,
  )

  it.live(
    'selects the file that reads a contribution table for a changed plugin command the record has no edge to',
    () =>
      Effect.gen(function* () {
        // The record names the plugin source through `fleet.test.ts`, which imports it, and never through
        // `w1.test.ts`, which reads the command table: a contributed command is reached by a generated index and a
        // dynamic import, so no import edge exists to follow. Landing on that record alone is how main went red.
        expect([...(yield* loadedBy('apps/cli/test/w1.test.ts'))], 'the record').not.toContain('plugins/fleet/src/cli/fleet.ts')
        yield* fixture.write('plugins/fleet/src/cli/fleet.ts', moduleFile('fleet', 9))
        expect(yield* selected).toStrictEqual({
          _tag: 'Selected',
          files: ['apps/cli/test/w1.test.ts', 'plugins/fleet/test/fleet.test.ts'],
          recorded: 2,
          unrecorded: [],
          added: ['table-readers'],
          why: { 'apps/cli/test/w1.test.ts': ['table-reader'], 'plugins/fleet/test/fleet.test.ts': ['imports plugins/fleet/src/cli/fleet.ts'] },
        })
      }).pipe(
        // The change is put back whether or not the answer was the one expected: the cases share one checkout, and a
        // failing assertion must not leave a modification behind for the next one to answer. A write that cannot happen
        // is a defect in the fixture, which is what `orDie` reports.
        Effect.ensuring(Effect.orDie(fixture.write('plugins/fleet/src/cli/fleet.ts', moduleFile('fleet', 5)))),
        Effect.provide(NodeServices.layer),
      ),
    180_000,
  )

  it.live(
    'spends the budget on what the change reaches, never on a cheaper file --related takes out',
    () =>
      Effect.gen(function* () {
        const seconds = { 'first.test.ts': { duration: 2000 }, 'second.test.ts': { duration: 1000 } }
        yield* fixture.write('node_modules/durations.json', JSON.stringify({ projects: { unit: { files: seconds } } }))
        yield* fixture.write('pair.ts', `${moduleFile('first', 3)}${moduleFile('second', 2)}`)
        const durations = fixture.path('node_modules/durations.json')
        const answer = yield* fixture.entry(['--json', '--related', '--budget', '2', '--file-overhead', '0', '--durations', durations])
        const selection = yield* Schema.decodeUnknownEffect(Schema.fromJsonString(Selection))(answer.stdout.trim())
        expect(selection, answer.stderr).toMatchObject({ files: ['first.test.ts'], unrelated: { files: ['second.test.ts'] } })
        expect(selection).not.toHaveProperty('deferred')
      }).pipe(
        Effect.ensuring(Effect.orDie(fixture.write('pair.ts', `${moduleFile('first', 1)}${moduleFile('second', 2)}`))),
        Effect.provide(NodeServices.layer),
      ),
    120_000,
  )

  it.live(
    'counts the direct tests of a batch that also edits the toolchain',
    () =>
      Effect.gen(function* () {
        yield* fixture.write('vitest.config.ts', `${config}export const edited = 1\n`)
        yield* fixture.write('pair.ts', `${moduleFile('first', 3)}${moduleFile('second', 2)}`)
        const answer = yield* fixture.entry(['--json', '--related', '--budget', '900'])
        const selection = yield* Schema.decodeUnknownEffect(Schema.fromJsonString(Selection))(answer.stdout.trim())
        expect(selection, answer.stderr).toMatchObject({
          bounded: { reason: 'toolchain', paths: ['vitest.config.ts'] },
          close: { 'first.test.ts': 1 },
          direct: { count: 1, left: [] },
        })
        // Nothing leaves a bounded sample: what no moved name reaches stays in it.
        expect(selection._tag === 'Selected' ? selection.files : [], answer.stderr).toContain('second.test.ts')
      }).pipe(
        Effect.ensuring(
          Effect.orDie(
            Effect.andThen(fixture.write('vitest.config.ts', config), fixture.write('pair.ts', `${moduleFile('first', 1)}${moduleFile('second', 2)}`)),
          ),
        ),
        Effect.provide(NodeServices.layer),
      ),
    120_000,
  )

  it.live(
    'starts no Vitest when the change selects no file, and says so',
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem
        const answer = yield* fixture.entry(['--run'])
        expect(answer.code, `the run: ${answer.stdout}${answer.stderr}`).toBe(0)
        // The one unit test file writes this marker; an empty selection that spawned `vitest run` would have run it.
        expect(yield* fs.exists(fixture.marker), `the run printed: ${answer.stdout}`).toBe(false)
        expect(answer.stdout).toContain('nothing to run')
      }).pipe(Effect.provide(NodeServices.layer)),
    120_000,
  )

  it.live(
    'refreshes the record with the import only the new run traverses, and still names the test for the same change',
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem
        // `g.ts` is committed and imported by nothing: the recorded map has no edge to it yet.
        expect([...(yield* loadedBy('a.test.ts'))], 'the record before the run').not.toContain('g.ts')
        yield* fixture.write('a.test.ts', markedTest(['g']))
        expect(yield* selected).toStrictEqual({
          _tag: 'Selected',
          files: ['a.test.ts'],
          recorded: 1,
          unrecorded: [],
          why: { 'a.test.ts': ['changed a.test.ts'] },
        })
        const answer = yield* fixture.entry(['--run'])
        expect(answer.code, `the selected run: ${answer.stdout}${answer.stderr}`).toBe(0)
        expect(yield* fs.exists(fixture.marker), 'the selected file ran').toBe(true)
        // The run recorded the edge, and the change did not move: recording never changes the revision the change is read
        // against, so the same diff still names the same file.
        expect([...(yield* loadedBy('a.test.ts'))], 'the record after the run').toContain('g.ts')
        expect(yield* selected).toStrictEqual({
          _tag: 'Selected',
          files: ['a.test.ts'],
          recorded: 1,
          unrecorded: [],
          why: { 'a.test.ts': ['changed a.test.ts'] },
        })
      }).pipe(Effect.provide(NodeServices.layer)),
    180_000,
  )

  it.live(
    'reports a bad flag as an error, never as an empty success',
    () =>
      Effect.gen(function* () {
        const answer = yield* fixture.entry(['--since-last-run'])
        expect(answer.code, `the entry: ${answer.stdout}${answer.stderr}`).toBe(2)
        expect(answer.stderr).toContain('unknown argument')
      }).pipe(Effect.provide(NodeServices.layer)),
    60_000,
  )
})

/**
 * `node --run t`: what an agent runs after an edit. The cases read the last line and the exit code, because those two are
 * what an agent acts on: a run that left something out must never look like one that did not.
 */
describe('node --run t', () => {
  const command = 'plugins/fleet/src/cli/fleet.ts'
  const test = 'plugins/fleet/test/fleet.test.ts'
  /** The fixture as committed again, whatever the case did: they share one checkout. */
  const restored = Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem
    yield* fixture.write(command, moduleFile('fleet', 5))
    yield* fixture.write('a.test.ts', markedTest([]))
    yield* fs.remove(fixture.path('plugins/fleet/test/slow.system.test.ts'), { force: true })
  }).pipe(Effect.orDie)
  const lastLine = (answer: CommandResult) => answer.stdout.trimEnd().split('\n').at(-1) ?? ''
  const checked = <A, E>(body: Effect.Effect<A, E, FileSystem.FileSystem | Path.Path | ChildProcessSpawner.ChildProcessSpawner>) =>
    restored.pipe(Effect.andThen(body), Effect.ensuring(restored), Effect.provide(NodeServices.layer))

  beforeAll(() => Effect.runPromise(restored.pipe(Effect.andThen(fixture.publish), Effect.provide(NodeServices.layer))), 120_000)

  it.live(
    'fetches the map a fresh checkout lacks, runs the affected files and passes; a fault in the same file is red, and the row survives it',
    () =>
      checked(
        Effect.gen(function* () {
          yield* fixture.write(command, moduleFile('fleet', 9))
          const green = yield* fixture.t([])
          expect(green.stdout, green.stderr).toContain('test map: main aaaaaaaaa, 0 min old')
          expect(green.stdout).toContain('left to the landing gate')
          expect(lastLine(green)).toMatch(/^t: PASS: 2 files, 2 tests passed; \d+ affected files? left to the landing gate$/u)
          expect(green.code).toBe(0)

          yield* fixture.write(command, moduleFile('fleet', -1))
          const red = yield* fixture.t([])
          expect(lastLine(red)).toContain('t: FAILED: 1 test failed, 1 passed')
          expect(red.code).toBe(1)

          yield* fixture.write(command, 'export const fleet = (\n')
          const broken = yield* fixture.t([])
          expect(broken.code, broken.stdout).toBe(1)
          // The file never loaded, so its run recorded no import of the command it still depends on.
          expect([...(yield* loadedBy(test))]).toContain(command)
        }),
      ),
    180_000,
  )

  it.live(
    'cuts at the cap, names how many it left out and exits 3',
    () =>
      checked(
        Effect.gen(function* () {
          yield* fixture.write(command, moduleFile('fleet', 9))
          const answer = yield* fixture.t(['--budget', '2'])
          expect(lastLine(answer), answer.stderr).toContain('PARTIAL, NOT A FULL PASS: 1 file, 1 test passed; 1 affected file left out')
          expect(answer.code).toBe(3)
        }),
      ),
    120_000,
  )

  it.live(
    'answers from the import graph when no map is reachable, says so, and never passes on it',
    () =>
      checked(
        Effect.gen(function* () {
          yield* fixture.forget
          yield* fixture.write(command, moduleFile('fleet', 9))
          const answer = yield* fixture.t([], fixture.path('no-such-map'))
          expect(answer.stdout, answer.stderr).toContain('test map: none (')
          expect(lastLine(answer)).toMatch(/PARTIAL, NOT A FULL PASS: 1 file, 1 test passed; .*left to the landing gate; selected from the import graph/u)
          expect(answer.code).toBe(3)
        }),
      ),
    120_000,
  )

  it.live(
    'runs nothing without an edit and exits 3; an edit no test loads is a pass that says no test ran',
    () =>
      checked(
        Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem
          yield* fs.remove(fixture.marker, { force: true })
          const clean = yield* fixture.t([])
          expect(lastLine(clean), clean.stderr).toContain('t: NOTHING RAN: no edit')
          expect(clean.code).toBe(3)
          yield* fixture.write('g.ts', moduleFile('g', 8))
          const unread = yield* fixture.t([])
          yield* fixture.write('g.ts', moduleFile('g', 7))
          expect(lastLine(unread), unread.stderr).toMatch(/(NO TEST AFFECTED|NOT A FULL PASS).*left to the landing gate/u)
          expect(yield* fs.exists(fixture.marker)).toBe(false)
        }),
      ),
    120_000,
  )

  it.live(
    'runs the files named and names the system file it skipped; a name that is no file is bad usage',
    () =>
      checked(
        Effect.gen(function* () {
          yield* fixture.write('plugins/fleet/test/slow.system.test.ts', pluginTest('fleet'))
          const both = yield* fixture.t(['plugins/fleet/test'])
          expect(lastLine(both), both.stderr).toContain('1 file, 1 test passed; system files not run: plugins/fleet/test/slow.system.test.ts')
          expect(both.code).toBe(3)
          const one = yield* fixture.t([test])
          expect(lastLine(one)).toBe('t: PASS: 1 file, 1 test passed')
          expect(one.code).toBe(0)
          const wrong = yield* fixture.t(['plugins/fleet/test/none.test.ts'])
          expect(wrong.stderr).toContain('no such file here')
          expect(wrong.code).toBe(2)
        }),
      ),
    120_000,
  )
})
