import * as NodeServices from '@effect/platform-node/NodeServices'
import { layerNode } from '@notrecode/host'
import { assert, describe, it } from '@effect/vitest'
import { Effect, FileSystem, Layer, Option, Path, Stream } from 'effect'
import { Digest, SecureRandom, Signature } from 'effect/crypto'
import { FetchHttpClient } from 'effect/http'
import { ChildProcess, ChildProcessSpawner } from 'effect/process'
import { type CacheContext, runTask, runVitest, taskKey } from '../cache.ts'
import { readTree } from '../inputs.ts'
import { type Entry, Stores } from '../store.ts'

const { generateSigner, localStore, lookup, sign, signerFromSeed, verify } = Stores
import type { Task } from '../tasks.ts'

/**
 * A key moves exactly when an input moves. Each test builds a throwaway git repository, so the tree it hashes is the one
 * the test wrote, and runs a real task (`node -e`) through the real local store.
 */
const layer = Layer.mergeAll(
  NodeServices.layer,
  layerNode,
  FetchHttpClient.layer,
  Digest.layerWebCrypto,
  Signature.layerWebCrypto.pipe(Layer.provide(SecureRandom.layerWebCrypto)),
)

const sh = (cwd: string, args: ReadonlyArray<string>) =>
  Effect.scoped(
    Effect.gen(function* () {
      const spawner = yield* ChildProcessSpawner.ChildProcessSpawner
      const handle = yield* spawner.spawn(ChildProcess.make('git', [...args], { cwd, stdin: 'ignore' }))
      return yield* handle.exitCode
    }),
  )

const repository = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem
  const path = yield* Path.Path
  const root = yield* fs.makeTempDirectoryScoped()
  const write = (file: string, text: string) =>
    Effect.gen(function* () {
      yield* fs.makeDirectory(path.dirname(path.join(root, file)), { recursive: true })
      yield* fs.writeFileString(path.join(root, file), text)
    })
  yield* write('package.json', '{}')
  yield* write('src/a.ts', 'export const a = 1\n')
  yield* write('plans/notes.md', 'notes\n')
  yield* write('.gitignore', 'out/\n')
  yield* sh(root, ['init', '-q'])
  yield* sh(root, ['add', '.'])
  yield* sh(root, ['-c', 'user.email=t@t', '-c', 'user.name=t', 'commit', '-qm', 'init'])
  const store = yield* fs.makeTempDirectoryScoped()

  const context: CacheContext = {
    cwd: root,
    stores: [localStore(store)],
    trust: 'any',
    trusted: { keys: [] },
    signer: undefined,
    environment: {},
    read: true,
  }
  return { root, write, remove: (file: string) => fs.remove(path.join(root, file)), context }
})

const task: Task = { name: 'probe', command: ['node', '-e', ''], roots: ['src'], env: ['PROBE_MODE'] }

/** `tooling/cache/test` → `tooling/cache` → `tooling` → this checkout, whose installed tree the fixture links. */
const checkout = [import.meta.dirname, '..', '..', '..'].join('/')

/**
 * A fixture repository with one Vitest project and a lane that reads `data/notes.txt` through Effect's FileSystem: a file
 * the lane needs and never imports, so the server's module graph has no edge to it. `node_modules` is a symlink to this
 * checkout's installed tree (its lane imports `effect`), and the cache directory lives inside the fixture, so the run
 * writes nothing into that tree.
 */
const fixture = (input: { readonly lane: string; readonly notes: string }) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem
    const path = yield* Path.Path
    const root = yield* fs.makeTempDirectoryScoped({ prefix: 'notrecode-cache-' })
    const write = (file: string, text: string) =>
      Effect.gen(function* () {
        yield* fs.makeDirectory(path.dirname(path.join(root, file)), { recursive: true })
        yield* fs.writeFileString(path.join(root, file), text)
      })
    yield* write('package.json', '{"type":"module","private":true}\n')
    yield* write('.gitignore', 'node_modules\n.cache\n')
    yield* write(
      'vitest.config.ts',
      `import { defineConfig } from 'vitest/config'\n\nexport default defineConfig({\n  cacheDir: '.cache/vitest',\n  test: { isolate: false, projects: [{ test: { name: 'unit', include: ['lane.test.ts'] } }] },\n})\n`,
    )
    yield* write('lane.test.ts', input.lane)
    yield* write('data/notes.txt', input.notes)
    yield* fs.symlink(path.join(checkout, 'node_modules'), path.join(root, 'node_modules'))
    yield* sh(root, ['init', '-q'])
    yield* sh(root, ['add', '.'])
    yield* sh(root, ['-c', 'user.email=t@t', '-c', 'user.name=t', 'commit', '-qm', 'init'])
    const directory = yield* fs.makeTempDirectoryScoped({ prefix: 'notrecode-cache-store-' })
    const pair = yield* generateSigner()

    const context: CacheContext = {
      cwd: root,
      stores: [localStore(directory)],
      trust: 'signed',
      trusted: { keys: [{ name: 'ci', publicKey: pair.publicKey }] },
      signer: signerFromSeed({ name: 'ci', seed: pair.seed }),
      environment: {},
      read: true,
    }
    return { root, directory, write, context }
  })

/**
 * One lane, as a string fixture with no `node:*` import: it reads the data file beside it through Effect's FileSystem and,
 * when `rewrite` is set, writes that file before it returns — a pass whose own inputs moved under it. It never asserts on
 * what it read: this suite drives it in-process, so a red lane would print its `FAIL` line into this suite's own log and
 * every reader of that log — a person or a gate scraping it — would owe it a rerun to tell the two apart. The cache's own
 * report (`hits`/`ran`/`stored`) says which bytes a pass describes.
 */
const laneOf = (input: { readonly rewrite?: string } = {}) => `import * as NodeServices from '@effect/platform-node/NodeServices'
import { Effect, FileSystem } from 'effect'
import { expect, test } from 'vitest'

const file = new URL('./data/notes.txt', import.meta.url).pathname

test('reads the data file beside it', async () => {
  const seen = await Effect.runPromise(
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem
      const text = yield* fs.readFileString(file)
      ${input.rewrite === undefined ? '' : `yield* fs.writeFileString(file, ${JSON.stringify(input.rewrite)})`}
      return text
    }).pipe(Effect.provide(NodeServices.layer)),
  )
  expect(seen.length).toBeGreaterThan(0)
})
`

/**
 * One `runVitest` over the fixture, with `process.exitCode` put back afterwards: an in-process Vitest sets it when the run
 * it drove failed, and that status belongs to the nested run, not to this suite.
 */
const laneRun = (context: CacheContext) =>
  Effect.acquireUseRelease(
    Effect.sync(() => process.exitCode),
    () => runVitest({ context, projects: ['unit'], filters: ['lane.test.ts'], cacheable: ['unit'] }),
    code =>
      Effect.sync(() => {
        process.exitCode = code
      }),
  )

/** Entries a local store directory holds, so "nothing was written" is a count of files rather than a field of the report. */
const storedEntries = (directory: string) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem
    const files = yield* fs.readDirectory(directory, { recursive: true }).pipe(Effect.orElseSucceed((): ReadonlyArray<string> => []))

    return files.filter(file => file.endsWith('.json')).length
  })

const keyOf = (context: CacheContext, probe: Task = task) =>
  Effect.flatMap(readTree(context.cwd), tree => Effect.map(taskKey({ task: probe, tree, context }), result => result.key))

describe('task keys', () => {
  it.effect(
    'move with an edited, added or deleted input, an env value or the command, and not with a file outside the roots',
    () =>
      Effect.scoped(
        Effect.gen(function* () {
          const repo = yield* repository
          const base = yield* keyOf(repo.context)
          yield* repo.write('plans/notes.md', 'other notes\n')
          yield* repo.write('out/build.js', 'ignored\n')
          assert.strictEqual(yield* keyOf(repo.context), base, 'a file outside the roots or ignored must not move the key')
          yield* repo.write('src/a.ts', 'export const a = 2\n')
          const edited = yield* keyOf(repo.context)
          assert.notStrictEqual(edited, base)
          yield* repo.write('src/a.ts', 'export const a = 1\n')
          assert.strictEqual(yield* keyOf(repo.context), base, 'the same bytes give the same key again')
          yield* repo.write('src/b.ts', 'export const b = 1\n')
          const added = yield* keyOf(repo.context)
          assert.notStrictEqual(added, base)
          yield* repo.remove('src/b.ts')
          yield* repo.remove('src/a.ts')
          assert.notStrictEqual(yield* keyOf(repo.context), base, 'a deleted input moves the key')
          yield* repo.write('src/a.ts', 'export const a = 1\n')
          yield* repo.write('package.json', '{"type":"module"}')
          assert.notStrictEqual(yield* keyOf(repo.context), base, 'a top-level file is an input of every task')
          yield* repo.write('package.json', '{}')
          assert.strictEqual(yield* keyOf(repo.context), base)
          assert.notStrictEqual(yield* keyOf({ ...repo.context, environment: { PROBE_MODE: 'x' } }), base)
          assert.notStrictEqual(yield* keyOf(repo.context, { ...task, command: ['node', '-e', '', 'x'] }), base)
        }),
      ).pipe(Effect.provide(layer)),
    20_000,
  )
})

describe('runTask', () => {
  it.effect(
    'reuses a pass for the same inputs, runs again once an input changes, and never stores a failure',
    () =>
      Effect.scoped(
        Effect.gen(function* () {
          const repo = yield* repository
          const first = yield* runTask({ task, context: repo.context })
          assert.isTrue(first.ok)
          assert.isUndefined(first.hit)
          const second = yield* runTask({ task, context: repo.context })
          assert.isDefined(second.hit, 'the same inputs reuse the stored pass')
          yield* repo.write('src/a.ts', 'export const a = 3\n')
          const third = yield* runTask({ task, context: repo.context })
          assert.isUndefined(third.hit, 'an edited input invalidates the pass')
          const failing: Task = { ...task, name: 'fails', command: ['node', '-e', 'throw 3'] }
          assert.isFalse((yield* runTask({ task: failing, context: repo.context })).ok)
          const again = yield* runTask({ task: failing, context: repo.context })
          assert.isFalse(again.ok)
          assert.isUndefined(again.hit, 'a failure is never served from the cache')
        }),
      ).pipe(Effect.provide(layer)),
    20_000,
  )
  it.effect(
    'a failure carries its whole output: the static diff reads every finding, not the last 40 lines (#2874)',
    () =>
      Effect.scoped(
        Effect.gen(function* () {
          const repo = yield* repository
          const noisy: Task = { ...task, name: 'noisy', command: ['node', '-e', 'for (let n = 1; n <= 60; n++) console.log(`finding ${n}`); process.exit(1)'] }
          const outcome = yield* runTask({ task: noisy, context: repo.context })
          assert.isFalse(outcome.ok)
          assert.include(outcome.detail, 'finding 1\n')
          assert.include(outcome.detail, 'finding 60')
        }),
      ).pipe(Effect.provide(layer)),
    20_000,
  )
})

describe('signed entries', () => {
  it.effect(
    'count only when a trusted key signed exactly these bytes',
    () =>
      Effect.scoped(
        Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem
          const trustedPair = yield* generateSigner()
          const strangerPair = yield* generateSigner()
          const trusted = { keys: [{ name: 'ci', publicKey: trustedPair.publicKey }] }
          const entry: Entry = { version: 1, key: 'k'.repeat(64), task: 'probe', ok: true, millis: 1, at: '2026-11-28T00:00:00.000Z', log: '' }
          const signed = yield* sign({ entry, signer: signerFromSeed({ name: 'ci', seed: trustedPair.seed }) })
          assert.isTrue(yield* verify({ entry: signed, trusted }))
          assert.isFalse(yield* verify({ entry: { ...signed, log: 'planted' }, trusted }), 'a changed field breaks the signature')
          assert.isFalse(yield* verify({ entry: { ...signed, key: 'j'.repeat(64) }, trusted }), 'a signature cannot be moved to another key')
          const stranger = yield* sign({ entry, signer: signerFromSeed({ name: 'ci', seed: strangerPair.seed }) })
          assert.isFalse(yield* verify({ entry: stranger, trusted }), 'a key not in trusted-keys.json cannot pose as ci')
          const directory = yield* fs.makeTempDirectoryScoped()
          const store = localStore(directory)
          yield* store.put(entry)
          assert.isTrue(
            Option.isSome(yield* lookup({ stores: [store], key: entry.key, trust: 'any', trusted })),
            'an unsigned local entry serves the inner loop',
          )
          assert.isTrue(Option.isNone(yield* lookup({ stores: [store], key: entry.key, trust: 'signed', trusted })), 'a gate needs a signature')
          yield* store.put(signed)
          assert.isTrue(Option.isSome(yield* lookup({ stores: [store], key: entry.key, trust: 'signed', trusted })))
        }),
      ).pipe(Effect.provide(layer)),
    20_000,
  )
})

describe('runVitest', () => {
  it.effect(
    'does not serve a signed pass to a lane whose data file changed',
    () =>
      Effect.scoped(
        Effect.gen(function* () {
          const repo = yield* fixture({ lane: laneOf(), notes: 'one\n' })
          const first = yield* laneRun(repo.context)
          assert.strictEqual(first.stored, 1, `the first pass is stored: ${first.notes.join(' | ')}`)
          const warm = yield* laneRun(repo.context)
          assert.strictEqual(warm.hits, 1, 'the same bytes reuse the pass')
          assert.strictEqual(warm.ran, 0)
          yield* repo.write('data/notes.txt', 'two\n')
          const changed = yield* laneRun(repo.context)
          assert.strictEqual(changed.hits, 0, 'a data file the lane reads and never imports is an input of its pass')
          assert.strictEqual(changed.ran, 1, 'so the lane runs again instead of reusing a verdict about the old bytes')
          assert.strictEqual(changed.stored, 1, 'and the pass it earned describes the new bytes')
          assert.deepStrictEqual([...changed.failed], [], 'the lane it ran is green')
        }),
      ).pipe(Effect.provide(layer)),
    120_000,
  )

  it.effect(
    'stores nothing when the data a lane read changed before it exited green',
    () =>
      Effect.scoped(
        Effect.gen(function* () {
          const repo = yield* fixture({ lane: laneOf({ rewrite: 'two\n' }), notes: 'one\n' })
          const run = yield* laneRun(repo.context)
          assert.deepStrictEqual([...run.failed], [], 'the lane itself passed')
          assert.strictEqual(run.stored, 0, 'a pass whose global inputs moved is not stored')
          assert.isTrue(
            run.notes.some(note => note.includes('global inputs changed')),
            `the run says why it stored nothing: ${run.notes.join(' | ')}`,
          )
          assert.strictEqual(yield* storedEntries(repo.directory), 0, 'the store holds nothing from this run')
        }),
      ).pipe(Effect.provide(layer)),
    120_000,
  )

  it.effect(
    'names a red file on stderr while the rest of the batch still runs',
    () =>
      Effect.scoped(
        Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem
          const spawner = yield* ChildProcessSpawner.ChildProcessSpawner
          const repo = yield* fixture({ lane: `import { expect, test } from 'vitest'\n\ntest('red', () => expect(1).toBe(2))\n`, notes: 'one\n' })
          // Green only once the line about the red file was read here, so a line printed after the batch turns it red too.
          yield* repo.write(
            'waits.test.ts',
            `import * as NodeServices from '@effect/platform-node/NodeServices'
import { Effect, FileSystem, Schedule } from 'effect'
import { test } from 'vitest'

test('ends after the red file was named', () =>
  Effect.runPromise(
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem
      yield* fs.access('.cache/named').pipe(Effect.retry(Schedule.spaced('20 millis')))
    }).pipe(Effect.provide(NodeServices.layer)),
  ), 20_000)
`,
          )
          yield* repo.write(
            'vitest.config.ts',
            `import { defineConfig } from 'vitest/config'\n\nexport default defineConfig({\n  cacheDir: '.cache/vitest',\n  test: { maxWorkers: 2, projects: [{ test: { name: 'unit', include: ['*.test.ts'] } }] },\n})\n`,
          )
          // A child, because a red file prints its FAIL lines: in this process they would land in this suite's own log.
          yield* repo.write(
            'run.ts',
            `import * as NodeServices from '@effect/platform-node/NodeServices'
import { Console, Effect, Layer } from 'effect'
import { Digest, SecureRandom, Signature } from 'effect/crypto'
import { FetchHttpClient } from 'effect/http'
import { layerNode } from '${checkout}/packages/host/src/index.ts'
import { runVitest } from '${checkout}/tooling/cache/cache.ts'

const layer = Layer.mergeAll(NodeServices.layer, layerNode, FetchHttpClient.layer, Digest.layerWebCrypto, Signature.layerWebCrypto.pipe(Layer.provide(SecureRandom.layerWebCrypto)))
const context = { cwd: import.meta.dirname, stores: [], trust: 'any', trusted: { keys: [] }, signer: undefined, environment: {}, read: true }
const outcome = await Effect.runPromise(runVitest({ context, projects: ['unit'], filters: [], cacheable: ['unit'] }).pipe(Effect.provide(layer)))
await Effect.runPromise(Console.log('\\n' + JSON.stringify({ ran: outcome.ran, failed: outcome.failed })))
`,
          )
          const child = yield* spawner.spawn(ChildProcess.make('node', ['run.ts'], { cwd: repo.root, stdin: 'ignore' }))
          const [named, stdout] = yield* Effect.all(
            [
              Stream.decodeText(child.stderr).pipe(
                Stream.splitLines,
                Stream.filter(line => line.startsWith('{"failing"')),
                Stream.tap(() =>
                  fs.makeDirectory(`${repo.root}/.cache`, { recursive: true }).pipe(Effect.andThen(fs.writeFileString(`${repo.root}/.cache/named`, ''))),
                ),
                Stream.runCollect,
              ),
              Stream.mkString(Stream.decodeText(child.stdout)),
            ],
            { concurrency: 'unbounded' },
          )
          assert.deepStrictEqual([...named], ['{"failing":"lane.test.ts"}'])
          assert.deepStrictEqual(JSON.parse(stdout.trim().split('\n').at(-1) ?? ''), { ran: 2, failed: ['lane.test.ts'] })
        }),
      ).pipe(Effect.provide(layer)),
    60_000,
  )
})
