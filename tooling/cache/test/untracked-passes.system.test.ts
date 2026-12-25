import * as NodeServices from '@effect/platform-node/NodeServices'
import { layerNode } from '@notrecode/host'
import { assert, describe, it } from '@effect/vitest'
import { Effect, FileSystem, Layer, Path, Record, Stream } from 'effect'
import { Digest, SecureRandom, Signature } from 'effect/crypto'
import { FetchHttpClient } from 'effect/http'
import { ChildProcess, ChildProcessSpawner } from 'effect/process'
import type { CacheContext } from '../cache.ts'
import { runVitest } from '../run-unit.ts'
import { Stores } from '../store.ts'

/**
 * A pass counts what is on disk at a path git does not track. Each case plants one way such a path changes: between two
 * runs the file must run again, during a run nothing may be stored. Every case has a folder of its own, because a change
 * in a folder also counts for a path that is missing from it.
 */
const layer = Layer.mergeAll(
  NodeServices.layer,
  layerNode,
  FetchHttpClient.layer,
  Digest.layerWebCrypto,
  Signature.layerWebCrypto.pipe(Layer.provide(SecureRandom.layerWebCrypto)),
)

/** `tooling/cache/test` → this checkout, whose installed packages the fixture links. */
const checkout = [import.meta.dirname, '..', '..', '..'].join('/')

const sh = (cwd: string, command: string, args: ReadonlyArray<string>) =>
  Effect.gen(function* () {
    const spawner = yield* ChildProcessSpawner.ChildProcessSpawner
    const code = Number(yield* spawner.exitCode(ChildProcess.make(command, [...args], { cwd, stdin: 'ignore' })))
    assert.strictEqual(code, 0, `${command} ${args.join(' ')}`)
  })

const imports = `import * as NodeServices from '@effect/platform-node/NodeServices'
import { Effect, FileSystem } from 'effect'
import { ChildProcess, ChildProcessSpawner } from 'effect/process'
import { expect, test } from 'vitest'
const run = effect => Effect.runPromise(effect.pipe(Effect.provide(NodeServices.layer)))
const read = file => run(Effect.flatMap(FileSystem.FileSystem, fs => fs.readFileString(file)))
const list = folder => run(Effect.flatMap(FileSystem.FileSystem, fs => fs.readDirectory(folder)))
`

const fixture = (files: Readonly<Record<string, string>>) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem
    const path = yield* Path.Path
    const make = Effect.gen(function* () {
      const root = yield* Effect.flatMap(fs.makeTempDirectoryScoped({ prefix: 'notrecode-unit-' }), fs.realPath)
      const write = (file: string, text: string) =>
        Effect.gen(function* () {
          yield* fs.makeDirectory(path.dirname(path.join(root, file)), { recursive: true })
          yield* fs.writeFileString(path.join(root, file), text)
        })
      yield* write('package.json', '{"type":"module","private":true}\n')
      yield* write('.gitignore', 'node_modules\nignored\n*.made\n')
      yield* write(
        'vitest.config.ts',
        `import { defineConfig } from 'vitest/config'
const setupFiles = process.env.NOTRECODE_TRACE_READS === '1' ? ['./tooling/vitest/trace-reads.ts'] : []
export default defineConfig({
  cacheDir: 'node_modules/.vitest',
  test: { experimental: { recordDependencies: true }, projects: [{ test: { name: 'unit', isolate: false, pool: 'threads', maxWorkers: 1, setupFiles, include: ['*.test.ts'] } }] },
})
`,
      )
      for (const file of ['tooling/vitest/trace-reads.ts', 'tooling/gate-cache/fs-calls.ts'])
        yield* write(file, yield* fs.readFileString(path.join(checkout, file)))
      for (const [file, text] of Object.entries(files)) yield* write(file, text)
      // The packages are links, and `.vitest` is the fixture's own: a run writes nothing into this checkout.
      yield* fs.makeDirectory(path.join(root, 'node_modules'))
      for (const name of ['effect', '@effect', 'vitest', 'rolldown'])
        yield* fs.symlink(path.join(checkout, 'node_modules', name), path.join(root, 'node_modules', name))
      yield* fs.makeDirectory(path.join(root, 'node_modules/.pnpm'))
      yield* fs.copyFile(path.join(checkout, 'node_modules/.pnpm/lock.yaml'), path.join(root, 'node_modules/.pnpm/lock.yaml'))
      yield* sh(root, 'git', ['init', '-q'])
      yield* sh(root, 'git', ['add', '.'])
      yield* sh(root, 'git', ['-c', 'user.email=t@t', '-c', 'user.name=t', 'commit', '-qm', 'init'])

      return { root, write }
    })
    const first = yield* make
    const pair = yield* Stores.generateSigner()
    const context: CacheContext = {
      cwd: first.root,
      stores: [Stores.localStore(yield* fs.makeTempDirectoryScoped({ prefix: 'notrecode-unit-store-' }))],
      trust: 'signed',
      trusted: { keys: [{ name: 'ci', publicKey: pair.publicKey }] },
      signer: Stores.signerFromSeed({ name: 'ci', seed: pair.seed }),
      environment: {},
      read: true,
      frozenInstall: true,
    }

    return { ...first, context, another: make }
  })

const missing = (context: CacheContext) => Effect.map(runVitest({ context, filters: [], plan: true }), outcome => new Set(outcome.missFiles))

const wait = (name: string, body: string) => `${imports}test('${name}', async () => {\n${body}\n})\n`
const edit = (body: string) => `  await run(Effect.gen(function* () {\n    const fs = yield* FileSystem.FileSystem\n${body}\n  }))`
const exists = (file: string) => `await run(Effect.flatMap(FileSystem.FileSystem, fs => fs.exists('${file}')))`

/** Changed after the run: the pass is served before, and the file runs again after. */
const between = {
  content: wait('content', `  expect((await read('ignored/content/a.txt')).length).toBe(3)`),
  'old-time': wait('old time', `  expect((await read('ignored/old-time/a.txt')).length).toBe(3)`),
  gone: wait('gone', `  expect((await read('ignored/gone/a.txt')).length).toBe(3)`),
  'later-probed': wait('later, asked for', `  ${exists('ignored/later-probed/b.txt')}`),
  'later-read': wait('later, read', `  await read('ignored/later-read/b.txt').catch(() => 'none')`),
  'later-folder': wait('later, a folder', `  await list('ignored/later-folder/deep').catch(() => [])`),
  listed: wait('listed', `  await list('ignored/listed')`),
  walked: wait('walked', `  await run(Effect.flatMap(FileSystem.FileSystem, fs => fs.readDirectory('ignored/walked', { recursive: true })))`),
  'tracked-folder': wait('a folder git tracks', `  await list('docs')`),
  'behind-link': wait('behind a link', `  expect((await read('pkg/node_modules/lib/ignored/a.txt')).length).toBe(3)`),
  child: wait(
    'a child',
    `  expect(Number(await run(Effect.flatMap(ChildProcessSpawner.ChildProcessSpawner, spawner => spawner.exitCode(ChildProcess.make('cat', ['ignored/child/a.txt'])))))).toBe(0)`,
  ),
} as const

/** No trace sees what a child reads, and its key holds only the tracked files (^ch7dn4rd): a repair there empties this list. */
const knownGaps = ['child: served to a checkout without the file', 'child: served after the change']

/** Changed while it runs, or out of the checkout: nothing is stored. */
const never = {
  deleted: wait('deleted', `  await read('ignored/deleted/a.txt')\n${edit(`    yield* fs.remove('ignored/deleted/a.txt')`)}`),
  'put-back': wait(
    'put back',
    `  await read('ignored/put-back/a.txt')\n${edit(`    yield* fs.writeFileString('ignored/put-back/a.txt', 'two')\n    yield* fs.utimes('ignored/put-back/a.txt', 1_700_000_000, 1_700_000_000)`)}`,
  ),
  'link-out': wait('link out', `  await read('ignored/link-out/away/a.txt')`),
  'link-out-folder': wait('link out, a folder', `  await list('ignored/link-out-folder/away')`),
} as const

/**
 * Another process changes what a test saw while it still runs: it puts an older folder in the place of the one read, by
 * name or through a link, or it removes or makes an ignored file in a folder git tracks. The two sides meet through files
 * outside the checkout, which no trace counts.
 */
const meeting = (name: string, meet: string, saw: string) =>
  wait(
    name,
    `  ${saw}
  await run(Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem
    yield* fs.writeFileString('${meet}/${name}-read', '')
    while (!(yield* fs.exists('${meet}/${name}-swapped'))) yield* Effect.sleep(5)
  }))`,
  )

describe('a pass that counts what git does not track', () => {
  it.live(
    'ends with every change of it, and is not stored from a run it changed in',
    () =>
      Effect.scoped(
        Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem
          const path = yield* Path.Path
          const meet = yield* fs.makeTempDirectoryScoped()
          const during = {
            ...never,
            swapped: meeting('swapped', meet, `await read('ignored/swapped/now/a.txt')`),
            retargeted: meeting('retargeted', meet, `await read('ignored/retargeted/now/a.txt')`),
            held: meeting('held', meet, `await read('notes/held.made')`),
            came: meeting('came', meet, exists('notes/came.made')),
          }
          const cases = { ...between, ...during }
          const repo = yield* fixture({
            ...Record.mapKeys(cases, name => `${name}.test.ts`),
            'docs/a.md': 'a',
            'notes/a.md': 'a',
            'lib/package.json': '{"name":"lib"}',
          })
          const outside = yield* fs.makeTempDirectoryScoped()
          yield* fs.writeFileString(path.join(outside, 'a.txt'), 'one')
          /** What a build leaves in a checkout: the same bytes in both. */
          const build = Effect.fn('build')(function* (at: { readonly root: string; readonly write: typeof repo.write }) {
            for (const name of [
              'content',
              'old-time',
              'gone',
              'later-probed',
              'later-read',
              'later-folder',
              'listed',
              'walked',
              'child',
              'deleted',
              'put-back',
            ])
              yield* at.write(`ignored/${name}/a.txt`, 'one')
            yield* fs.utimes(path.join(at.root, 'ignored/old-time/a.txt'), 1_700_000_000, 1_700_000_000)
            yield* at.write('ignored/walked/deep/a.txt', 'one')
            yield* at.write('lib/ignored/a.txt', 'one')
            yield* at.write('notes/held.made', 'one')
            yield* fs.makeDirectory(path.join(at.root, 'pkg/node_modules'), { recursive: true })
            yield* fs.symlink('../../lib', path.join(at.root, 'pkg/node_modules/lib'))
            for (const [name, now] of [
              ['swapped', 'now'],
              ['retargeted', 'first'],
            ] as const) {
              yield* at.write(`ignored/${name}/${now}/a.txt`, 'one')
              yield* at.write(`ignored/${name}/next/a.txt`, 'two')
            }
            yield* fs.symlink('first', path.join(at.root, 'ignored/retargeted/now'))
            for (const name of ['link-out', 'link-out-folder']) {
              yield* fs.makeDirectory(path.join(at.root, 'ignored', name), { recursive: true })
              yield* fs.symlink(outside, path.join(at.root, 'ignored', name, 'away'))
            }
          })
          yield* build(repo)
          const other = yield* repo.another
          const there = { ...repo.context, cwd: other.root }
          const bare = yield* missing(there)
          assert.strictEqual(bare.size, Object.keys(cases).length, 'nothing is stored yet')

          const at = (name: string) => path.join(repo.root, 'ignored', name)
          const swap = Effect.fn('swap')(function* (name: string, change: Effect.Effect<void, unknown>) {
            yield* fs.watch(meet).pipe(
              Stream.filterEffect(() => fs.exists(path.join(meet, `${name}-read`))),
              Stream.runHead,
            )
            yield* change
            yield* fs.writeFileString(path.join(meet, `${name}-swapped`), '')
          })
          yield* Effect.forkScoped(
            swap('swapped', Effect.andThen(fs.rename(at('swapped/now'), at('swapped/before')), fs.rename(at('swapped/next'), at('swapped/now')))),
          )
          yield* Effect.forkScoped(swap('retargeted', Effect.andThen(fs.remove(at('retargeted/now')), fs.symlink('next', at('retargeted/now')))))
          yield* Effect.forkScoped(swap('held', fs.remove(path.join(repo.root, 'notes/held.made'))))
          yield* Effect.forkScoped(swap('came', repo.write('notes/came.made', 'one')))
          const first = yield* runVitest({ context: repo.context, filters: [] })
          assert.deepStrictEqual([...first.failed], [], first.notes.join(' | '))
          const wrong: Array<string> = []
          const held = yield* missing(repo.context)
          for (const name of Object.keys(during)) if (!held.has(`${name}.test.ts`)) wrong.push(`${name}: stored`)
          for (const name of Object.keys(between)) if (held.has(`${name}.test.ts`)) wrong.push(`${name}: not served before the change`)

          // The other host's checkout: without the build, with the same build, with one file of it different.
          const without = yield* missing(there)
          for (const name of ['content', 'old-time', 'gone', 'listed', 'walked', 'behind-link', 'child'])
            if (!without.has(`${name}.test.ts`)) wrong.push(`${name}: served to a checkout without the file`)
          yield* build(other)
          const same = yield* missing(there)
          for (const name of Object.keys(between)) if (same.has(`${name}.test.ts`)) wrong.push(`${name}: not served to a checkout with the same files`)
          yield* other.write('ignored/content/a.txt', 'two')
          if (!(yield* missing(there)).has('content.test.ts')) wrong.push('content: served to a checkout with another file')

          const changes = {
            content: repo.write('ignored/content/a.txt', 'two'),
            'old-time': Effect.andThen(
              repo.write('ignored/old-time/a.txt', 'two'),
              fs.utimes(path.join(repo.root, 'ignored/old-time/a.txt'), 1_700_000_000, 1_700_000_000),
            ),
            gone: fs.remove(path.join(repo.root, 'ignored/gone/a.txt')),
            'later-probed': repo.write('ignored/later-probed/b.txt', 'one'),
            'later-read': repo.write('ignored/later-read/b.txt', 'one'),
            'later-folder': repo.write('ignored/later-folder/deep/a.txt', 'one'),
            listed: repo.write('ignored/listed/b.txt', 'one'),
            walked: repo.write('ignored/walked/deep/b.txt', 'one'),
            'tracked-folder': repo.write('docs/b.made', 'one'),
            'behind-link': repo.write('lib/ignored/a.txt', 'two'),
            child: repo.write('ignored/child/a.txt', 'two'),
          } satisfies { readonly [Name in keyof typeof between]: Effect.Effect<void, unknown> }
          for (const change of Object.values(changes)) yield* change
          const again = yield* missing(repo.context)
          for (const name of Object.keys(between)) if (!again.has(`${name}.test.ts`)) wrong.push(`${name}: served after the change`)
          assert.strictEqual(wrong.join('\n'), knownGaps.join('\n'))
        }),
      ).pipe(Effect.provide(layer)),
    // One real Vitest run over every case.
    120_000,
  )
})
