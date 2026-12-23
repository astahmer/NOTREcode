import * as NodeServices from '@effect/platform-node/NodeServices'
import { afterAll, assert, beforeAll, describe, it } from '@effect/vitest'
import { Effect, FileSystem, Path, Stream } from 'effect'
import { ChildProcess, ChildProcessSpawner } from 'effect/process'
import { expect } from 'vitest'

/**
 * `.github/scripts/unit-shard.sh` decides what one CI `unit` shard runs. On `main` the job handed `--changed <base>` to
 * Vitest, which re-derives the answer from the last run's record and cannot say why it refused; the script asks the
 * landed selector (`node --run test:select`) instead, decodes the answer, and turns every answer it cannot vouch for
 * into a full shard (`plans/work/ci-providers.md` section 7).
 *
 * These hold it to that in a real, small Git and Vitest repository: its own `vitest.config.ts`, three test files whose
 * records come from three real sharded runs, and a baseline published by the script's own `stage`. The three shards'
 * file lists are compared with what an unsharded selection names, so a change can neither lose a file nor run one twice.
 */
const repoRoot = new URL('../../../', import.meta.url).pathname
const script = `${repoRoot}.github/scripts/unit-shard.sh`

/** The record the fixture's `vitest.config.ts` pins, read by the selector the same way the real one is. */
const fixtureFiles = (modules: { readonly lib: number; readonly other: number }) => ({
  // The selector itself imports the landed implementation, so the fixture answers with the same rules CI reads.
  'select.ts': `import * as NodeRuntime from '@effect/platform-node/NodeRuntime'
import * as NodeServices from '@effect/platform-node/NodeServices'
import { Console, Effect } from 'effect'
import { select } from '${repoRoot}plugins/project-checks/src/test-select.ts'

const args = process.argv.slice(2)
const at = args.indexOf('--base')
const base = at === -1 ? undefined : args[at + 1]
NodeRuntime.runMain(
  Effect.gen(function* () {
    const answer = yield* select({ base, directory: process.cwd() })
    yield* Console.log(JSON.stringify(answer.selection))
  }).pipe(Effect.provide(NodeServices.layer)),
)
`,
  // A test-run stand-in that prints the argv it was handed: the script's own answer, with no second runner to disagree.
  'recorder.ts': `console.log(process.argv.slice(2).join('\\u0000'))\n`,
  'junk.ts': `process.stdout.write('{ "tag": ')\n`,
  'empty.ts': `process.stdout.write(JSON.stringify({ _tag: 'Selected', files: [], recorded: 0, unrecorded: [] }))\n`,
  'foreign.ts': `process.stdout.write(JSON.stringify({ _tag: 'Selected', files: ['../outside.test.ts'], recorded: 0, unrecorded: [] }))\n`,
  'package.json': `${JSON.stringify(
    {
      name: 'unit-shard-fixture',
      private: true,
      type: 'module',
      scripts: {
        'test:select': 'node select.ts',
        'test:unit': 'node node_modules/vitest/vitest.mjs run --project unit',
      },
    },
    null,
    2,
  )}\n`,
  'pnpm-lock.yaml': "lockfileVersion: '9.0'\n",
  '.gitignore': 'node_modules\ntest-reports\n',
  'vitest.config.ts': `import { defineConfig } from 'vitest/config'

export default defineConfig({
  cacheDir: 'node_modules/.vitest',
  test: { experimental: { recordDependencies: true }, projects: [{ test: { name: 'unit', include: ['*.test.ts'] } }] },
})
`,
  'src/lib.ts': `export const lib = ${String(modules.lib)}\n`,
  'src/other.ts': `export const other = ${String(modules.other)}\n`,
  'a.test.ts': `import { expect, it } from 'vitest'
import { lib } from './src/lib.ts'

it('a', () => {
  expect(lib).toBeGreaterThan(0)
})
`,
  'b.test.ts': `import { expect, it } from 'vitest'
import { other } from './src/other.ts'

it('b', () => {
  expect(other).toBeGreaterThan(0)
})
`,
  'c.test.ts': `import { expect, it } from 'vitest'

it('c', () => {
  expect(1).toBe(1)
})
`,
})

type Run = { readonly code: number; readonly stdout: string; readonly stderr: string }

/**
 * The `HOME` of every process the fixture spawns: a directory beside the checkout, never the checkout itself. Tools
 * write to their user data directory (`vitest`'s `.vitest-secret-token` under `~/Library/Application Support`), and a
 * `HOME` inside the checkout would turn that write into an untracked file the selector must read as a change — the
 * second shard would then run whole instead of selecting, for a reason no CI checkout ever has.
 */
const homeOf = (dir: string) => `${dir}-home`

/**
 * The `TMPDIR` of every process the fixture spawns, beside the checkout like `homeOf`. The script's `mktemp` holds the
 * selector's answer and the selector writes `vitest list --json` to a temporary file: with no `TMPDIR` they would land
 * in the host's `/tmp`, and a full `/tmp` (a small tmpfs shared by a whole test run) turns the answer into "could not
 * answer", so a shard runs whole for a reason that belongs to the machine, not to the change.
 */
const tmpOf = (dir: string) => `${dir}-tmp`

/** One real process in the fixture: git, a Vitest run, the fixture's selector, or the script under test. */
const exec = (input: { readonly dir: string; readonly command: string; readonly args: ReadonlyArray<string> }) =>
  // `spawn` hands out a handle tied to a scope: the child is waited on and reaped inside it.
  Effect.scoped(
    Effect.gen(function* () {
      const spawner = yield* ChildProcessSpawner.ChildProcessSpawner
      const handle = yield* spawner.spawn(
        ChildProcess.make(input.command, [...input.args], {
          cwd: input.dir,
          stdin: 'ignore',
          extendEnv: false,
          env: { PATH: process.env['PATH'] ?? '', HOME: homeOf(input.dir), TMPDIR: tmpOf(input.dir), GIT_TERMINAL_PROMPT: '0' },
        }),
      )
      const [code, stdout, stderr] = yield* Effect.all(
        [handle.exitCode, Stream.mkString(Stream.decodeText(handle.stdout)), Stream.mkString(Stream.decodeText(handle.stderr))],
        { concurrency: 'unbounded' },
      )

      return { code: Number(code), stdout, stderr } satisfies Run
    }),
  )

const execOk = (input: { readonly dir: string; readonly command: string; readonly args: ReadonlyArray<string> }) =>
  Effect.gen(function* () {
    const result = yield* exec(input)

    assert.strictEqual(result.code, 0, `${input.command} ${input.args.join(' ')} must succeed: ${result.stderr}`)
    return result
  })

/** One scratch repository, its three real shard records, and the baseline the script publishes from them. */
const build = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem
  const path = yield* Path.Path
  const dir = yield* fs.makeTempDirectory({ prefix: 'notrecode-unit-shard-' })
  const baseline = `${dir}-baseline`
  const modules = path.join(dir, 'node_modules')
  yield* fs.makeDirectory(modules, { recursive: true })
  yield* fs.makeDirectory(homeOf(dir), { recursive: true })
  yield* fs.makeDirectory(tmpOf(dir), { recursive: true })
  // The real dependency tree, linked one entry at a time so the fixture gets its own `node_modules/.vitest`: a real
  // Vitest run in the fixture must record into the fixture, never into this checkout's cache.
  const repoModules = path.join(repoRoot, 'node_modules')
  const entries = (yield* fs.readDirectory(repoModules)).filter(entry => entry !== '.vitest')
  yield* Effect.forEach(entries, entry => Effect.ignore(fs.symlink(path.join(repoModules, entry), path.join(modules, entry))), {
    concurrency: 8,
  })
  const write = (file: string, text: string) =>
    Effect.gen(function* () {
      const target = path.join(dir, file)
      yield* fs.makeDirectory(path.dirname(target), { recursive: true })
      yield* fs.writeFileString(target, text)
    })
  for (const [file, text] of Object.entries(fixtureFiles({ lib: 1, other: 2 }))) yield* write(file, text)

  const git = (args: ReadonlyArray<string>) => execOk({ dir, command: 'git', args })
  yield* git(['init', '--quiet', '--initial-branch=main'])
  yield* git(['-c', 'user.name=notrecode CI', '-c', 'user.email=ci@notrecode.invalid', '-c', 'commit.gpgsign=false', 'add', '-A'])
  yield* git(['-c', 'user.name=notrecode CI', '-c', 'user.email=ci@notrecode.invalid', '-c', 'commit.gpgsign=false', 'commit', '--quiet', '-m', 'fixture'])
  const head = (yield* execOk({ dir, command: 'git', args: ['rev-parse', 'HEAD'] })).stdout.trim()

  // Three real sharded runs, one record each, published by the script's own `stage`: the baseline CI would restore.
  for (const shard of [1, 2, 3]) {
    yield* Effect.ignore(fs.remove(path.join(modules, '.vitest'), { recursive: true, force: true }))
    yield* execOk({ dir, command: 'node', args: ['--run', 'test:unit', '--', `--shard=${String(shard)}/3`] })
    yield* execOk({
      dir,
      command: 'bash',
      args: [script, 'stage', '--root', dir, '--shard', String(shard), '--sha', head, '--out', `${baseline}/shard-${String(shard)}`],
    })
  }
  yield* Effect.ignore(fs.remove(path.join(modules, '.vitest'), { recursive: true, force: true }))

  return { dir, head, baseline, path, fs }
})

type Fixture = Effect.Success<typeof build>

let fixture: Fixture
/** Whether `beforeAll` finished: a fixture that never got built has nothing to remove. */
let built = false

beforeAll(
  () =>
    Effect.runPromise(build.pipe(Effect.provide(NodeServices.layer))).then(scratch => {
      fixture = scratch
      built = true
    }),
  120_000,
)

afterAll(() =>
  Effect.runPromise(
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem
      // Its own failure is the one worth reading: there is nothing to remove yet.
      if (!built) return
      yield* Effect.ignore(fs.remove(fixture.dir, { recursive: true, force: true }))
      yield* Effect.ignore(fs.remove(fixture.baseline, { recursive: true, force: true }))
      yield* Effect.ignore(fs.remove(homeOf(fixture.dir), { recursive: true, force: true }))
      yield* Effect.ignore(fs.remove(tmpOf(fixture.dir), { recursive: true, force: true }))
    }).pipe(Effect.provide(NodeServices.layer)),
  ),
)

/** Back to the recorded commit: a tracked file restored, an untracked one removed, the shard logs cleared. */
const reset = Effect.gen(function* () {
  const { dir, fs, path } = fixture
  yield* execOk({ dir, command: 'git', args: ['checkout', '--quiet', '--', '.'] })
  yield* execOk({ dir, command: 'git', args: ['clean', '--quiet', '-fd'] })
  yield* Effect.ignore(fs.remove(path.join(dir, 'test-reports'), { recursive: true, force: true }))
})

/** One tracked edit, so the change the selector reads is a real working-copy edit against the recorded commit. */
const edit = (file: string, text: string) => fixture.fs.writeFileString(fixture.path.join(fixture.dir, file), text)

/** The script's own answer for one shard: its exit code and what it printed. */
const shard = (args: ReadonlyArray<string>, dir = fixture.dir) => exec({ dir, command: 'bash', args: [script, 'run', '--root', dir, ...args] })

/** The `unit` files one shard handed the runner, read back from the log the script tees: no flag, only paths. */
const named = (shardNumber: number, dir = fixture.dir) =>
  Effect.gen(function* () {
    const file = fixture.path.join(dir, 'test-reports', `unit-${String(shardNumber)}.log`)
    const exists = yield* fixture.fs.exists(file)
    if (!exists) return []
    const text = (yield* fixture.fs.readFileString(file)).trim()

    // SAFETY: the fixture's recorder prints its own argv, one NUL-separated line, so every split entry is one argument.
    const arguments_ = text === '' ? [] : text.split('\u0000')
    return arguments_.filter(argument => !argument.startsWith('--'))
  })

/** What an unsharded selection names for the same change, from the fixture's own selector. */
const selection = () =>
  Effect.gen(function* () {
    const result = yield* execOk({ dir: fixture.dir, command: 'node', args: ['--run', 'test:select', '--', '--json', '--base', fixture.head] })

    // SAFETY: the fixture selector prints `JSON.stringify` of the landed `Selection`, whose only tags are `Selected`
    // and `Full`; the assertions below read `files` only after `_tag` says `Selected`.
    return JSON.parse(result.stdout.trim()) as { readonly _tag: string; readonly files?: ReadonlyArray<string> }
  })

/** Another checkout of the fixture as it stands, with its links kept as links: the one a second CI job would have. */
const checkoutCopy = Effect.gen(function* () {
  const { fs, path } = fixture
  const holder = yield* fs.makeTempDirectoryScoped({ prefix: 'notrecode-unit-shard-copy-' })
  const dir = path.join(holder, 'checkout')
  yield* execOk({ dir: fixture.dir, command: 'cp', args: ['-RP', fixture.dir, dir] })
  yield* fs.makeDirectory(homeOf(dir))
  yield* fs.makeDirectory(tmpOf(dir))

  return dir
})

/**
 * What each of the three shards named, in `--shard` order. They run together, each in its own checkout as the three CI
 * jobs do: a shard installs the restored records into the checkout it runs in, so two of them never share one.
 */
const threeShards = Effect.scoped(
  Effect.gen(function* () {
    const copies = yield* Effect.all([checkoutCopy, checkoutCopy], { concurrency: 'unbounded' })

    return yield* Effect.forEach(
      [fixture.dir, ...copies],
      (dir, index) =>
        Effect.gen(function* () {
          const shardNumber = index + 1
          const result = yield* shard(
            ['--shard', String(shardNumber), '--base', fixture.head, '--baseline', fixture.baseline, '--unit', 'node recorder.ts'],
            dir,
          )
          assert.strictEqual(result.code, 0, `shard ${String(shardNumber)} must finish: ${result.stdout}${result.stderr}`)

          return yield* named(shardNumber, dir)
        }),
      { concurrency: 'unbounded' },
    )
  }),
)

describe('the unit shard selection', () => {
  it.live(
    'names the edited test file once across the three shards, matching an unsharded selection with no duplicate',
    () =>
      Effect.gen(function* () {
        yield* reset
        // A real edit to the test's own assertion: a comment-only edit is inert by design (`test-select-inert`), and this
        // case is about a changed test file being named once, not about what a comment reaches.
        const before = yield* fixture.fs.readFileString(fixture.path.join(fixture.dir, 'b.test.ts'))
        yield* edit('b.test.ts', before.replace('expect(other).toBeGreaterThan(0)', 'expect(other).toBeGreaterThan(1)'))
        const lists = yield* threeShards
        // Each shard names the edited file exactly once; `--shard` is what divides them between the three jobs.
        expect(lists).toStrictEqual([['b.test.ts'], ['b.test.ts'], ['b.test.ts']])
        for (const list of lists) expect(new Set(list).size, 'no shard names a file twice').toBe(list.length)
        // The same change, asked without a shard: the script and the selector must name the same files.
        const answer = yield* selection()
        expect(answer._tag).toBe('Selected')
        expect(answer.files).toStrictEqual([...new Set(lists.flat())])
      }).pipe(Effect.provide(NodeServices.layer)),
    120_000,
  )

  it.live(
    'publishes a baseline that still carries an unchanged test, so a later edit to its dependency selects it',
    () =>
      Effect.gen(function* () {
        yield* reset
        const before = yield* fixture.fs.readFileString(fixture.path.join(fixture.dir, 'b.test.ts'))
        yield* edit('b.test.ts', before.replace('expect(other).toBeGreaterThan(0)', 'expect(other).toBeGreaterThan(1)'))
        const path = fixture.path
        const published = yield* fixture.fs.makeTempDirectory({ prefix: 'notrecode-unit-shard-next-' })
        // A warm run: each shard restored the baseline, ran its share of the selection with the real runner, and
        // published what it holds.
        for (const shardNumber of [1, 2, 3]) {
          const ran = yield* shard(['--shard', String(shardNumber), '--base', fixture.head, '--baseline', fixture.baseline])
          assert.strictEqual(ran.code, 0, ran.stdout)
          yield* execOk({
            dir: fixture.dir,
            command: 'bash',
            args: [
              script,
              'stage',
              '--root',
              fixture.dir,
              '--shard',
              String(shardNumber),
              '--sha',
              fixture.head,
              '--out',
              path.join(published, `shard-${String(shardNumber)}`),
            ],
          })
        }
        // The restored records are kept and the fresh one is added beside them under its own name: an unchanged test
        // keeps its dependencies, which a publish that overwrote the map would have dropped.
        // SAFETY: `stage` wrote this file one statement ago from its own manifest object, so `records` is the string
        // array it was handed.
        const manifest = JSON.parse(yield* fixture.fs.readFileString(path.join(published, 'shard-1', 'manifest.json'))) as {
          readonly records: ReadonlyArray<string>
        }
        expect(manifest.records.length).toBeGreaterThan(1)
        expect(manifest.records.some(record => record.startsWith('unit-map-shard-1-'))).toBe(true)

        // A green baseline at the same tip: an edit to a module only an unchanged test loaded selects that test.
        yield* reset
        yield* edit('src/lib.ts', 'export const lib = 5\n')
        const answered = yield* shard(['--shard', '2', '--base', fixture.head, '--baseline', published, '--unit', 'node recorder.ts'])
        yield* fixture.fs.remove(published, { recursive: true, force: true })
        assert.strictEqual(answered.code, 0, answered.stdout)
        expect(yield* named(2)).toStrictEqual(['a.test.ts'])
      }).pipe(Effect.provide(NodeServices.layer)),
    180_000,
  )

  it.live(
    'runs the whole shard when the base commit is not in this checkout',
    () =>
      Effect.gen(function* () {
        yield* reset
        const result = yield* shard(['--shard', '1', '--base', 'f'.repeat(40), '--baseline', fixture.baseline, '--unit', 'node recorder.ts'])
        assert.strictEqual(result.code, 0, result.stderr)
        expect(result.stdout).toContain('not in this checkout')
        expect(yield* named(1), 'a full shard hands the runner no file').toStrictEqual([])
      }).pipe(Effect.provide(NodeServices.layer)),
    120_000,
  )

  it.live(
    'runs the whole shard when the run names no base at all',
    () =>
      Effect.gen(function* () {
        yield* reset
        const result = yield* shard(['--shard', '1', '--base', '', '--unit', 'node recorder.ts'])
        assert.strictEqual(result.code, 0, result.stderr)
        expect(result.stdout).toContain('names no base commit')
        expect(yield* named(1)).toStrictEqual([])
      }).pipe(Effect.provide(NodeServices.layer)),
    120_000,
  )

  it.live(
    'runs the whole shard when one shard of the baseline was never published',
    () =>
      Effect.gen(function* () {
        yield* reset
        const fs = fixture.fs
        const incomplete = yield* fs.makeTempDirectory({ prefix: 'notrecode-unit-shard-partial-' })
        for (const shardNumber of [1, 2]) {
          yield* execOk({
            dir: fixture.dir,
            command: 'cp',
            args: ['-R', `${fixture.baseline}/shard-${String(shardNumber)}`, `${incomplete}/shard-${String(shardNumber)}`],
          })
        }
        const result = yield* shard(['--shard', '1', '--base', fixture.head, '--baseline', incomplete, '--unit', 'node recorder.ts'])
        yield* fs.remove(incomplete, { recursive: true, force: true })
        assert.strictEqual(result.code, 0, result.stderr)
        expect(result.stdout).toContain('shard 3/3')
        expect(result.stdout).toContain('the whole shard')
        expect(yield* named(1)).toStrictEqual([])
      }).pipe(Effect.provide(NodeServices.layer)),
    120_000,
  )

  it.live(
    'runs the whole shard when the baseline describes another commit',
    () =>
      Effect.gen(function* () {
        yield* reset
        const fs = fixture.fs
        const stale = yield* fs.makeTempDirectory({ prefix: 'notrecode-unit-shard-stale-' })
        yield* execOk({ dir: fixture.dir, command: 'cp', args: ['-R', `${fixture.baseline}/.`, stale] })
        for (const shardNumber of [1, 2, 3]) {
          const file = fixture.path.join(stale, `shard-${String(shardNumber)}`, 'manifest.json')
          // SAFETY: the file is one manifest `stage` wrote, so it is a JSON object of scalars and a record list.
          const manifest = JSON.parse(yield* fs.readFileString(file)) as {
            readonly schema: string
            readonly provider: string
            readonly platform: string
            readonly lockfile: string
            readonly shard: number
            readonly chain: number
            readonly records: ReadonlyArray<string>
          }
          yield* fs.writeFileString(file, `${JSON.stringify({ ...manifest, sha: 'e'.repeat(40) })}\n`)
        }
        const result = yield* shard(['--shard', '1', '--base', fixture.head, '--baseline', stale, '--unit', 'node recorder.ts'])
        yield* fs.remove(stale, { recursive: true, force: true })
        assert.strictEqual(result.code, 0, result.stderr)
        expect(result.stdout).toContain('sha is')
        expect(yield* named(1)).toStrictEqual([])
      }).pipe(Effect.provide(NodeServices.layer)),
    120_000,
  )

  it.live(
    'runs the whole shard when the selector prints no JSON it can read',
    () =>
      Effect.gen(function* () {
        yield* reset
        const result = yield* shard(['--shard', '1', '--base', fixture.head, '--select', 'node junk.ts', '--unit', 'node recorder.ts'])
        assert.strictEqual(result.code, 0, result.stderr)
        expect(result.stdout).toContain('no answer a JSON reader accepts')
        expect(yield* named(1)).toStrictEqual([])
      }).pipe(Effect.provide(NodeServices.layer)),
    120_000,
  )

  it.live(
    'runs the whole shard when a record names a path outside this checkout',
    () =>
      Effect.gen(function* () {
        yield* reset
        const result = yield* shard(['--shard', '1', '--base', fixture.head, '--select', 'node foreign.ts', '--unit', 'node recorder.ts'])
        assert.strictEqual(result.code, 0, result.stderr)
        expect(result.stdout).toContain('outside this checkout')
        expect(yield* named(1)).toStrictEqual([])
      }).pipe(Effect.provide(NodeServices.layer)),
    120_000,
  )

  it.live(
    'spawns no test process when the selection names nothing, and says so by name',
    () =>
      Effect.gen(function* () {
        yield* reset
        const result = yield* shard(['--shard', '1', '--base', fixture.head, '--select', 'node empty.ts', '--unit', 'node recorder.ts'])
        assert.strictEqual(result.code, 0, result.stderr)
        expect(result.stdout).toContain('nothing to run')
        expect(yield* fixture.fs.exists(fixture.path.join(fixture.dir, 'test-reports', 'unit-1.log'))).toBe(false)
      }).pipe(Effect.provide(NodeServices.layer)),
    120_000,
  )

  it.live(
    'runs the whole shard when the run asked for every test',
    () =>
      Effect.gen(function* () {
        yield* reset
        const result = yield* shard(['--shard', '1', '--base', fixture.head, '--full', 'true', '--baseline', fixture.baseline, '--unit', 'node recorder.ts'])
        assert.strictEqual(result.code, 0, result.stderr)
        expect(result.stdout).toContain('[full-ci]')
        expect(yield* named(1)).toStrictEqual([])
      }).pipe(Effect.provide(NodeServices.layer)),
    120_000,
  )

  it.live(
    'prints a cache key that pins the epoch, provider, platform, lockfile, commit and shard',
    () =>
      Effect.gen(function* () {
        const key = (shardNumber: number) =>
          execOk({
            dir: fixture.dir,
            command: 'bash',
            args: [script, 'map-key', '--root', fixture.dir, '--sha', fixture.head, '--shard', String(shardNumber), '--provider', 'github'],
          }).pipe(Effect.map(result => result.stdout.trim()))
        const first = yield* key(1)
        expect(first).toMatch(/^unit-map\.v1\.github-[a-z0-9]+-[a-z0-9_]+\.\w+\.\w{40}\.1$/u)
        expect(yield* key(2)).toBe(first.replace(/\.1$/u, '.2'))
        expect(first).toContain(fixture.head)
      }).pipe(Effect.provide(NodeServices.layer)),
    120_000,
  )
})
