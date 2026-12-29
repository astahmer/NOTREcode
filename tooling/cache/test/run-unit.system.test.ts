import * as NodeServices from '@effect/platform-node/NodeServices'
import { Host, layerNode } from '@notrecode/host'
import { assert, describe, it } from '@effect/vitest'
import { Clock, Console, Effect, FileSystem, Layer, Path, Schedule, Schema, Stream, Struct } from 'effect'
import { Digest, SecureRandom, Signature } from 'effect/crypto'
import { FetchHttpClient } from 'effect/http'
import { ChildProcess, ChildProcessSpawner } from 'effect/process'
import { PassVoids } from '../../land-queue/pass-voids.ts'
import { ShardPlan } from '../../land-shard/shard-plan.ts'
import type { CacheContext } from '../cache.ts'
import { runVitest } from '../run-unit.ts'
import { Stores } from '../store.ts'

/**
 * A verdict earned once is served everywhere, and only where it is still true. Each test runs real Vitest over a
 * throwaway repository through the real local store, then changes one thing a test file depends on and asks which files
 * would run again (`plan`, which starts nothing).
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

/** A switch outside the checkout that ends no pass: Node looks for the file itself, out of the recorder's sight. */
const isThere = `const isThere = path => {
  try {
    process.loadEnvFile(path)
    return true
  } catch {
    return false
  }
}
`
const imports = `import * as NodeServices from '@effect/platform-node/NodeServices'
import { Effect, FileSystem } from 'effect'
import { ChildProcess, ChildProcessSpawner } from 'effect/process'
import { expect, test } from 'vitest'
const run = effect => Effect.runPromise(effect.pipe(Effect.provide(NodeServices.layer)))
const read = file => run(Effect.flatMap(FileSystem.FileSystem, fs => fs.readFileString(file)))
const list = folder => run(Effect.flatMap(FileSystem.FileSystem, fs => fs.readDirectory(folder)))
`

/** One test file per way an input reaches a test. */
const lanes = {
  'plain.test.ts': `import { expect, test } from 'vitest'\ntest('needs nothing', () => expect(1).toBe(1))\n`,
  'imports.test.ts': `import { expect, test } from 'vitest'\nimport { value } from './src/value.ts'\ntest('imports', () => expect(value).toBeGreaterThan(0))\n`,
  'reads.test.ts': `${imports}test('reads', async () => expect((await read('data/notes.txt')).length).toBeGreaterThan(0))\n`,
  'lists.test.ts': `${imports}test('lists', async () => expect((await run(Effect.flatMap(FileSystem.FileSystem, fs => fs.readDirectory('docs')))).length).toBeGreaterThan(0))\n`,
  'walks.test.ts': `${imports}test('walks', async () => {
  const found = await run(Effect.flatMap(FileSystem.FileSystem, fs => fs.readDirectory('docs', { recursive: true })))
  expect(found.length).toBeGreaterThan(0)
})\n`,
  'globs.test.ts': `${imports}test('globs', async () => {
  const found = await run(Effect.flatMap(FileSystem.FileSystem, fs => fs.glob('**/*.md', { root: 'docs' })))
  expect(found.length).toBeGreaterThan(0)
})\n`,
  'spawns.test.ts': `${imports}test('spawns', async () => {
  const code = await run(Effect.flatMap(ChildProcessSpawner.ChildProcessSpawner, spawner => spawner.exitCode(ChildProcess.make('cat', ['child/input.txt']))))
  expect(Number(code)).toBe(0)
})\n`,
  // `linked` is a tracked symlink to `behind`: git tracks no path through it.
  'links.test.ts': `${imports}test('reads through a link', async () => {
  expect((await read('linked/notes.txt')).length).toBeGreaterThan(0)
  expect(await run(Effect.flatMap(FileSystem.FileSystem, fs => fs.exists('linked/later.txt')))).toBe(false)
})\n`,
  // Started elsewhere, told where this checkout is by a variable only.
  'env.test.ts': `${imports}test('names the checkout in a variable', async () => {
  const options = { cwd: '/', env: { FIXTURE: process.cwd() }, extendEnv: true }
  const code = await run(Effect.flatMap(ChildProcessSpawner.ChildProcessSpawner, spawner => spawner.exitCode(ChildProcess.make('sh', ['-c', 'cat "$FIXTURE/child/input.txt"'], options))))
  expect(Number(code)).toBe(0)
})\n`,
  // The same without the variable: what else could lead it here nobody can rule out.
  'outside.test.ts': `${imports}test('starts a child elsewhere', async () => {
  process.env.OWN = 'none'
  const options = { cwd: '/', env: { FIXTURE: 'none' }, extendEnv: true }
  const code = await run(Effect.flatMap(ChildProcessSpawner.ChildProcessSpawner, spawner => spawner.exitCode(ChildProcess.make('sh', ['-c', 'exit 0'], options))))
  expect(Number(code)).toBe(0)
})\n`,
  // Rolldown reads `src/entry.ts` through its native binding: no traced call names it.
  'bundles.test.ts': `import { expect, test } from 'vitest'
import { rolldown } from 'rolldown'
test('bundles', async () => {
  const built = await rolldown({ input: 'src/entry.ts', logLevel: 'silent' })
  expect((await built.generate({})).output.length).toBe(1)
})\n`,
  'shared-a.test.ts': `import { expect, test } from 'vitest'\nimport { shared } from './src/shared.ts'\ntest('a', () => expect(shared.length).toBeGreaterThan(0))\n`,
  'shared-b.test.ts': `import { expect, test } from 'vitest'\nimport { shared } from './src/shared.ts'\ntest('b', () => expect(shared.length).toBeGreaterThan(0))\n`,
} as const

const sources = {
  'src/entry.ts': 'export const entry = 1\n',
  'src/value.ts': 'export const value = 1\n',
  'src/shared.ts': `import * as NodeServices from '@effect/platform-node/NodeServices'
import { Effect, FileSystem } from 'effect'
export const shared = await Effect.runPromise(Effect.flatMap(FileSystem.FileSystem, fs => fs.readFileString('data/shared.txt')).pipe(Effect.provide(NodeServices.layer)))
`,
  'data/notes.txt': 'one\n',
  'data/shared.txt': 'one\n',
  'docs/a.md': 'a\n',
  'docs/more/a.md': 'a\n',
  'child/input.txt': 'one\n',
  'behind/notes.txt': 'one\n',
}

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
      yield* write('.gitignore', 'node_modules\nignored\n')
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
      if ('behind/notes.txt' in files) yield* fs.symlink('behind', path.join(root, 'linked'))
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

const libManifest = (target: string) => `${JSON.stringify({ name: '@notrecode/lib', type: 'module', exports: { './value': target } })}\n`

/** A pnpm workspace whose test imports a sibling package by name, compiled under this checkout's own module cache key. */
const workspace = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem
  const path = yield* Path.Path
  const own = (file: string) => Effect.map(fs.readFileString(path.join(checkout, file)), text => [file, text] as const)
  const copied = yield* Effect.forEach(['tooling/vitest/cache-key.ts', 'tooling/workspace-cycles/cycles.ts'], own)
  const files = {
    ...Object.fromEntries(copied),
    'pnpm-workspace.yaml': 'packages:\n  - packages/*\n',
    'tsconfig.base.json': '{"compilerOptions":{"strict":true}}\n',
    'tsconfig.json': '{"extends":"./tsconfig.base.json","include":["packages"]}\n',
    'tooling/audit/tsconfig.json': '{"extends":"../../tsconfig.base.json"}\n',
    'packages/lib/package.json': libManifest('./src/value.ts'),
    'packages/lib/src/value.ts': 'export const value = 1\n',
    'packages/lib/src/other.ts': 'export const other = 1\n',
    'packages/unused/package.json': '{"name":"@notrecode/unused"}\n',
    'vitest.config.ts': `import { defineConfig } from 'vitest/config'
import { CacheKey } from './tooling/vitest/cache-key.ts'
const setupFiles = process.env.NOTRECODE_TRACE_READS === '1' ? ['./tooling/vitest/trace-reads.ts'] : []
export default defineConfig({
  cacheDir: 'node_modules/.vitest',
  test: { experimental: { recordDependencies: true }, projects: [{ plugins: [CacheKey.plugin()], test: { name: 'unit', isolate: false, pool: 'threads', maxWorkers: 1, setupFiles, include: ['*.test.ts'] } }] },
})
`,
    'plain.test.ts': lanes['plain.test.ts'],
    'exported.test.ts': `import { expect, test } from 'vitest'\nimport { value } from '@notrecode/lib/value'\ntest('imports by name', () => expect(value).toBe(1))\n`,
  }
  const link = (root: string) =>
    Effect.gen(function* () {
      yield* fs.makeDirectory(path.join(root, 'node_modules/@notrecode'))
      yield* fs.symlink('../../packages/lib', path.join(root, 'node_modules/@notrecode/lib'))
    })
  const repo = yield* fixture(files)
  yield* link(repo.root)

  return { ...repo, another: Effect.tap(repo.another, ({ root }) => link(root)) }
})

/** An installed package's file, in the fixture's own package folder. */
const fake = 'node_modules/.pnpm/fake@1.0.0/node_modules/fake/index.txt'
const missing = (context: CacheContext) => Effect.map(runVitest({ context, filters: [], plan: true }), outcome => [...outcome.missFiles].sort())
/** Their reads are out of the trace's sight, so no pass of theirs is stored. */
const unseen = ['bundles.test.ts', 'env.test.ts', 'outside.test.ts', 'spawns.test.ts']
const all = Object.keys(lanes).sort()

// Rolldown's Linux binding reads /usr/bin/ldd. A shared worker carries that outside read into every later
// file, so exercise the native bundler in its own run and keep the other verdicts independent of file order.
const runLanes = Effect.fnUntraced(function* (context: CacheContext) {
  const bundle = 'bundles.test.ts'
  const native = yield* runVitest({ context, filters: [bundle] })
  assert.deepStrictEqual([native.failed, native.ran, native.passedTests, native.stored], [[], 1, 1, 0], native.notes.join(' | '))
  const rest = yield* runVitest({ context, filters: all.filter(file => file !== bundle) })
  assert.deepStrictEqual([rest.failed, rest.ran, rest.passedTests, rest.stored], [[], 12, 12, 9], rest.notes.join(' | '))
})

/**
 * Every way a test takes what a tracked file holds. `from` is the row's own tracked file (`ways/<row>/one.txt`), `folder`
 * the folder around it, `to` a path outside the checkout; each body ends on the text it got, so an edited file is a red.
 */
const ways = {
  'node-copy-file': `await new Promise((done, fail) => fs.copyFile(from, to, error => (error ? fail(error) : done())))\nreturn text(to)`,
  'node-copy-file-sync': `fs.copyFileSync(from, to)\nreturn text(to)`,
  'node-copy-file-promise': `await promises.copyFile(from, to)\nreturn text(to)`,
  'node-cp': `await new Promise((done, fail) => fs.cp(from, to, error => (error ? fail(error) : done())))\nreturn text(to)`,
  'node-cp-sync-folder': `fs.cpSync(folder, to, { recursive: true })\nreturn text(to + '/one.txt')`,
  'node-cp-promise-folder': `await promises.cp(pathToFileURL(folder), to, { recursive: true })\nreturn text(to + '/one.txt')`,
  'node-link': `fs.linkSync(from, to)\nreturn text(to)`,
  'node-link-promise': `await promises.link(from, to)\nreturn text(to)`,
  'node-symlink': `fs.symlinkSync(from, to)\nreturn text(to)`,
  'node-symlink-relative': `await promises.symlink(relative(fs.realpathSync(out), from), to)\nreturn text(to)`,
  'node-symlink-folder': `fs.symlinkSync(folder, to)\nreturn text(to + '/one.txt')`,
  'node-rename': `fs.renameSync(from, to)\nconst found = text(to)\nfs.renameSync(to, from)\nreturn found`,
  'node-rename-folder': `await promises.rename(folder, to)\nconst found = text(to + '/one.txt')\nawait promises.rename(to, folder)\nreturn found`,
  'node-open': `const file = fs.openSync(from)\nconst found = fs.readFileSync(file, 'utf8')\nfs.closeSync(file)\nreturn found`,
  'node-open-promise': `const file = await promises.open(from)\nconst found = await file.readFile('utf8')\nawait file.close()\nreturn found`,
  'node-stream': `return (await Array.fromAsync(fs.createReadStream(from, 'utf8'))).join('')`,
  'node-stream-class': `return (await Array.fromAsync(new fs.ReadStream(from, { encoding: 'utf8' }))).join('')`,
  'node-blob': `return (await fs.openAsBlob(from)).text()`,
  'node-glob': `return fs.globSync(folder + '/*.txt').length === 1 ? 'one\\n' : 'more'`,
  'node-glob-promise': `return (await Array.fromAsync(promises.glob(folder + '/*.txt'))).length === 1 ? 'one\\n' : 'more'`,
  'effect-copy-file': `await run(fs => fs.copyFile(from, to))\nreturn text(to)`,
  'effect-copy': `await run(fs => fs.copy(from, to))\nreturn text(to)`,
  'effect-copy-folder': `await run(fs => fs.copy(folder, to))\nreturn text(to + '/one.txt')`,
  'effect-link': `await run(fs => fs.link(from, to))\nreturn text(to)`,
  'effect-symlink': `await run(fs => fs.symlink(from, to))\nreturn text(to)`,
  'effect-symlink-folder': `await run(fs => fs.symlink(folder, to))\nreturn text(to + '/one.txt')`,
  'effect-rename': `await run(fs => fs.rename(from, to))\nconst found = text(to)\nawait run(fs => fs.rename(to, from))\nreturn found`,
  'effect-open': `return run(fs => Effect.scoped(Effect.flatMap(fs.open(from), file => Effect.map(file.readAlloc(4), Option.match({ onNone: () => '', onSome: bytes => new TextDecoder().decode(bytes) })))))`,
  'effect-stream': `return run(fs => Stream.mkString(Stream.decodeText(fs.stream(from))))`,
  'effect-glob': `return (await run(fs => fs.glob('*.txt', { root: folder }))).length === 1 ? 'one\\n' : 'more'`,
  'child-copy': `childProcess.execFileSync('cp', ['ways/child-copy/one.txt', to])\nreturn text(to)`,
  'child-elsewhere': `childProcess.execFileSync('cp', [from, to], { cwd: out })\nreturn text(to)`,
  'child-script': `fs.writeFileSync(out + '/copy.sh', 'cp "' + from + '" copied')\nchildProcess.execFileSync('sh', ['copy.sh'], { cwd: out })\nreturn text(to)`,
  'child-input': `return childProcess.execFileSync('sh', [], { cwd: out, input: 'cat "' + from + '"', encoding: 'utf8' })`,
  'child-stdin': `const child = childProcess.spawn('sh', [], { cwd: out })\nchild.stdin.end('cat "' + from + '"')\nreturn (await Array.fromAsync(child.stdout.setEncoding('utf8'))).join('')`,
  'child-link': `fs.symlinkSync(folder, to)\nreturn childProcess.execFileSync('cat', ['copied/one.txt'], { cwd: out, encoding: 'utf8' })`,
  'node-copy-bytes': `fs.copyFileSync(Buffer.from(from), to)\nreturn text(to)`,
  'child-relative-folder': `return childProcess.execFileSync('cat', ['one.txt'], { cwd: 'ways/child-relative-folder', encoding: 'utf8' })`,
  'child-from-above': `return childProcess.execFileSync('cat', [relative(dirname(process.cwd()), from)], { cwd: dirname(process.cwd()), encoding: 'utf8' })`,
  'child-climbing': `return childProcess.execFileSync('cat', [relative(fs.realpathSync(out), from)], { cwd: out, encoding: 'utf8' })`,
  'child-promisified': `return (await promisify(childProcess.execFile)('cat', [from], { cwd: out })).stdout`,
  'child-input-bytes': `return childProcess.execFileSync('sh', [], { cwd: out, input: Buffer.from('cat "' + from + '"'), encoding: 'utf8' })`,
  'child-script-handle': `const file = await promises.open(out + '/copy.sh', 'w')\nawait file.writeFile('cat "' + from + '"')\nawait file.close()\nreturn childProcess.execFileSync('sh', ['copy.sh'], { cwd: out, encoding: 'utf8' })`,
  'child-script-stream': `const file = fs.createWriteStream(out + '/copy.sh')\nawait new Promise(done => file.end('cat "' + from + '"', done))\nreturn childProcess.execFileSync('sh', ['copy.sh'], { cwd: out, encoding: 'utf8' })`,
  'child-message': `fs.writeFileSync(out + '/child.mjs', 'import fs from "node:fs"\\nprocess.once("message", file => process.send(fs.readFileSync(file, "utf8"), () => process.disconnect()))')
const child = childProcess.fork(out + '/child.mjs', [], { cwd: out, execArgv: [] })
const answer = new Promise(done => child.once('message', done))
child.send(from)
return await answer`,
  'child-worker': `const worker = new Worker('const { parentPort, workerData } = require("node:worker_threads"); parentPort.postMessage(require("node:fs").readFileSync(workerData, "utf8"))', { eval: true, workerData: from })\nreturn await new Promise(done => worker.once('message', done))`,
  // A variable set on the test's own process, which every child it starts inherits.
  'child-own-variable': `process.env.FIXTURE = from\ntry {\n  return childProcess.execFileSync('sh', ['-c', 'cat "$FIXTURE"'], { cwd: out, encoding: 'utf8' })\n} finally {\n  delete process.env.FIXTURE\n}`,
  'child-own-variable-copied': `process.env.FIXTURE = from\ntry {\n  return childProcess.execFileSync('sh', ['-c', 'cat "$FIXTURE"'], { cwd: out, env: { ...process.env }, encoding: 'utf8' })\n} finally {\n  delete process.env.FIXTURE\n}`,
  'effect-child-own-variable': `process.env.FIXTURE = from
const child = ChildProcess.make('sh', ['-c', 'cat "$FIXTURE" > copied'], { cwd: out, extendEnv: true })
await Effect.runPromise(Effect.flatMap(ChildProcessSpawner.ChildProcessSpawner, spawner => spawner.exitCode(child)).pipe(Effect.provide(NodeServices.layer))).finally(() => delete process.env.FIXTURE)
return text(to)`,
  'effect-child-script': `await run(fs => fs.writeFileString(out + '/copy.sh', 'cp "' + from + '" copied'))
await Effect.runPromise(Effect.flatMap(ChildProcessSpawner.ChildProcessSpawner, spawner => spawner.exitCode(ChildProcess.make('sh', ['copy.sh'], { cwd: out }))).pipe(Effect.provide(NodeServices.layer)))
return text(to)`,
} as const
/** Written once: the tree rule counts every import a file spells, in a child script too. */
const nodeImports = `import childProcess from 'node:child_process'
import fs from 'node:fs'`
const wayTest = (name: string, body: string) => `import * as NodeServices from '@effect/platform-node/NodeServices'
import { Effect, FileSystem, Option, Stream } from 'effect'
import { ChildProcess, ChildProcessSpawner } from 'effect/process'
${nodeImports}
import promises from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, relative } from 'node:path'
import { pathToFileURL } from 'node:url'
import { promisify } from 'node:util'
import { Worker } from 'node:worker_threads'
import { expect, test } from 'vitest'
const run = use => Effect.runPromise(Effect.flatMap(FileSystem.FileSystem, use).pipe(Effect.provide(NodeServices.layer)))
const folder = process.cwd() + '/ways/${name}'
const from = folder + '/one.txt'
// Outside the checkout, so the recorder does not see what is read there.
const text = file => fs.readFileSync(file, 'utf8')
test('${name}', async () => {
  const out = fs.mkdtempSync(tmpdir() + '/notrecode-way-')
  const to = out + '/copied'
  const take = async () => {
${body}
  }
  expect(await take().finally(() => fs.rmSync(out, { recursive: true, force: true }))).toBe('one\\n')
})
`

/**
 * Every way a module keeps what it read for the worker's next test file. `take` is the module two test files call: the first
 * call reads the row's own `kept/<row>/one.txt`, the second gets the kept text.
 */
const kept = {
  map: `const texts = new Map()
export const take = () => texts.get(from) ?? (texts.set(from, fs.readFileSync(from, 'utf8')), texts.get(from))`,
  promise: `let text
export const take = () => (text ??= fs.promises.readFile(from, 'utf8'))`,
  effect: `let text
export const take = () => (text ??= Effect.runPromise(Effect.flatMap(FileSystem.FileSystem, files => files.readFileString(from)).pipe(Effect.provide(NodeServices.layer))))`,
  process: `const texts = ((globalThis.__notrecodeProcessState ??= new Map()).get(from) ?? globalThis.__notrecodeProcessState.set(from, new Map()).get(from))
export const take = () => texts.get('one') ?? (texts.set('one', fs.readFileSync(from, 'utf8')), texts.get('one'))`,
  package: `import { keep } from 'keeper'
export const take = () => keep(from)`,
  child: `let text
export const take = () => (text ??= childProcess.execFileSync('cat', [from], { encoding: 'utf8' }))`,
  // Its first file skips every test, so no hook of it runs.
  skipped: `const text = fs.readFileSync(from, 'utf8')
export const take = () => text`,
} as const
const keeping = (name: string, body: string) => `import * as NodeServices from '@effect/platform-node/NodeServices'
import { Effect, FileSystem } from 'effect'
${nodeImports}
const from = 'kept/${name}/one.txt'
${body}
`
const keptTest = (name: string, call: string) => `import { expect, test } from 'vitest'
import { take } from './kept/${name}/take.ts'
${call}('${name}', async () => expect(await take()).toBe('one\\n'))
`

describe('unit verdicts', () => {
  it.effect(
    'depend on what a module read for an earlier file of the worker and kept',
    () =>
      Effect.scoped(
        Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem
          const path = yield* Path.Path
          const names = Struct.keys(kept)
          const repo = yield* fixture({
            'kept/unrelated.txt': 'one\n',
            ...Object.fromEntries(
              names.flatMap(name => [
                [`kept/${name}/one.txt`, 'one\n'],
                [`kept/${name}/take.ts`, keeping(name, kept[name])],
                // Vitest starts with the larger file.
                [`${name}-a.test.ts`, `${keptTest(name, name === 'skipped' ? 'test.skip' : 'test')}// ${'first '.repeat(100)}\n`],
                [`${name}-b.test.ts`, keptTest(name, 'test')],
              ]),
            ),
          })
          const keeper = path.join(repo.root, 'node_modules/keeper')
          yield* fs.makeDirectory(keeper)
          yield* fs.writeFileString(path.join(keeper, 'package.json'), '{"name":"keeper","version":"1.0.0","type":"module","exports":"./index.js"}\n')
          yield* fs.writeFileString(
            path.join(keeper, 'index.js'),
            `${nodeImports}\nconst texts = new Map()\nexport const keep = from => texts.get(from) ?? (texts.set(from, fs.readFileSync(from, 'utf8')), texts.get(from))\n`,
          )
          const first = yield* runVitest({ context: repo.context, filters: [] })
          assert.deepStrictEqual(first.failed, [], first.notes.join(' | '))
          const gate = yield* repo.another
          const context = { ...repo.context, cwd: gate.root }
          const second = names.map(name => `${name}-b.test.ts`).sort()
          const without = (files: ReadonlyArray<string>) => second.filter(file => !files.includes(file))
          // The child's module is dropped with the first file, so the second starts a child of its own.
          const served = second.filter(file => file !== 'child-b.test.ts')
          assert.deepStrictEqual(without(yield* missing(context)), served, 'the clean passes are served')

          // One at a time: a neighbour's input, which a package's read or a child spreads, must not be what refuses a pass.
          const stale: Array<string> = []
          for (const name of names) {
            yield* gate.write(`kept/${name}/one.txt`, 'two\n')
            if (!(yield* missing(context)).includes(`${name}-b.test.ts`)) stale.push(name)
            yield* gate.write(`kept/${name}/one.txt`, 'one\n')
          }
          assert.deepStrictEqual(stale, [], 'served although what they were handed has changed')

          yield* gate.write('kept/unrelated.txt', 'two\n')
          const unrelated = yield* missing(context)
          assert.deepStrictEqual(without(unrelated), served, 'an unrelated file')
        }),
      ).pipe(Effect.provide(layer)),
    // One real Vitest run over every row.
    120_000,
  )

  it.effect(
    'depend on a tracked file however the test took it: copied, linked, moved, opened, streamed or listed, and are not kept when a child took it',
    () =>
      Effect.scoped(
        Effect.gen(function* () {
          const names = Struct.keys(ways)
          const repo = yield* fixture({
            'ways/unrelated/one.txt': 'one\n',
            ...Object.fromEntries(names.map(name => [`ways/${name}/one.txt`, 'one\n'])),
            ...Object.fromEntries(names.map(name => [`${name}.test.ts`, wayTest(name, ways[name])])),
          })
          const first = yield* runVitest({ context: repo.context, filters: [] })
          const children = names
            .filter(name => name.includes('child-'))
            .map(name => `${name}.test.ts`)
            .sort()
          assert.deepStrictEqual([first.failed, first.stored], [[], names.length - children.length], first.notes.join(' | '))
          assert.deepStrictEqual(first.unseen.map(entry => entry.file).sort(), children, 'nothing records what a child reads')
          const gate = yield* repo.another
          const context = { ...repo.context, cwd: gate.root }
          assert.deepStrictEqual(yield* missing(context), children, 'the clean passes are served')

          yield* gate.write('ways/unrelated/one.txt', 'two\n')
          assert.deepStrictEqual(yield* missing(context), children, 'an unrelated file')
          yield* gate.write('ways/unrelated/one.txt', 'one\n')

          const table = 'tooling/gate-cache/fs-calls.ts'
          const recorder = yield* Effect.flatMap(FileSystem.FileSystem, fs => fs.readFileString(`${checkout}/${table}`))
          yield* gate.write(table, `${recorder}\n// a fix\n`)
          assert.deepStrictEqual(yield* missing(context), names.map(name => `${name}.test.ts`).sort(), 'a pass another recorder stored is refused')
          yield* gate.write(table, recorder)

          for (const name of names) yield* name.includes('glob') ? gate.write(`ways/${name}/two.txt`, 'two\n') : gate.write(`ways/${name}/one.txt`, 'two\n')
          const again = yield* missing(context)
          assert.deepStrictEqual(
            names.filter(name => !again.includes(`${name}.test.ts`)),
            [],
            'served although the file they took has changed',
          )
        }),
      ).pipe(Effect.provide(layer)),
    // One real Vitest run over every row.
    120_000,
  )

  // The live clock: a path git does not track is compared with the time the run started.
  it.live(
    'serve another checkout of the same bytes, and only the files an edit cannot reach',
    () =>
      Effect.scoped(
        Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem
          const path = yield* Path.Path
          const repo = yield* fixture({ ...sources, ...lanes })
          // The lander's environment, which neither another host's shard nor a run by hand has.
          const lander = { CI: '1', NOTRECODE_HEAVY_QUEUE: 'off', NOTRECODE_TEST_REMOTE_SLOT: '2', NOTRECODE_CACHE_URL: 'elsewhere' }
          const shard = { ...repo.context, environment: lander }
          yield* runLanes(shard)

          // A gate's checkout: other folder, no record, no trace, no CI.
          const gate = yield* repo.another
          const context = { ...repo.context, cwd: gate.root }
          assert.deepStrictEqual(yield* missing(context), unseen, 'every pass is served without a record in the asking checkout')

          const faults: ReadonlyArray<readonly [keyof typeof sources, string, string, ReadonlyArray<string>]> = [
            ['src/value.ts', 'export const value = 0\n', 'an imported module', ['imports.test.ts']],
            ['data/notes.txt', '', 'a file read through FileSystem', ['reads.test.ts']],
            ['behind/notes.txt', '', 'a file read through a tracked link', ['links.test.ts']],
            ['src/entry.ts', 'export const entry = (\n', 'a source only a bundler reads', []],
          ]
          for (const [file, text, what, expected] of faults) {
            const before = sources[file]
            yield* gate.write(file, text)
            assert.deepStrictEqual(yield* missing(context), [...expected, ...unseen].sort(), what)
            yield* gate.write(file, before)
          }
          // Read once, while a shared module loaded: its importers run again, and so may any file the same worker ran later.
          yield* gate.write('data/shared.txt', '')
          assert.includeMembers(yield* missing(context), ['shared-a.test.ts', 'shared-b.test.ts'])
          yield* gate.write('data/shared.txt', sources['data/shared.txt'])
          yield* gate.write('docs/b.md', 'b\n')
          assert.deepStrictEqual(
            yield* missing(context),
            ['globs.test.ts', 'lists.test.ts', 'walks.test.ts', ...unseen].sort(),
            'a file added to a listed folder',
          )
          yield* fs.remove(path.join(gate.root, 'docs/b.md'))
          yield* gate.write('docs/more/b.md', 'b\n')
          assert.deepStrictEqual(
            yield* missing(context),
            ['globs.test.ts', 'walks.test.ts', ...unseen].sort(),
            'a file further down reaches only the tests that walked there',
          )
          yield* fs.remove(path.join(gate.root, 'docs/more/b.md'))
          yield* gate.write('behind/later.txt', '')
          assert.deepStrictEqual(yield* missing(context), ['links.test.ts', ...unseen].sort(), 'a file added where a link leads')
          yield* fs.remove(path.join(gate.root, 'behind/later.txt'))
          yield* fs.remove(path.join(gate.root, 'linked'))
          yield* fs.symlink('docs', path.join(gate.root, 'linked'))
          assert.deepStrictEqual(yield* missing(context), ['links.test.ts', ...unseen].sort(), 'a link pointed elsewhere')
          yield* gate.write('data/notes.txt', '')
          // The gate folds what both of its runs read into the lander's map.
          yield* gate.write('node_modules/.vitest/reads/earlier.test.ts.json', '{}')
          const red = yield* runVitest({ context, filters: ['reads.test.ts', 'plain.test.ts'] })
          assert.deepStrictEqual([red.failed, red.hits, red.ran, red.stored], [['reads.test.ts'], 1, 1, 0], 'the fault itself is caught')
          assert.isTrue(yield* fs.exists(path.join(gate.root, 'node_modules/.vitest/reads/earlier.test.ts.json')), "an earlier run's trace stays")
        }),
      ).pipe(Effect.provide(layer)),
    // Three real Vitest runs and ten tree reads.
    120_000,
  )

  it.live(
    'count every folder for a test that calls import.meta.glob, and not for one that only names it',
    () =>
      Effect.scoped(
        Effect.gen(function* () {
          const test = `import { expect, test } from 'vitest'\n`
          const repo = yield* fixture({
            'docs/a.ts': 'export {}\n',
            'calls.test.ts': `${test}const found = import.meta.glob('./docs/*.ts')\ntest('calls', () => expect(Object.keys(found)).toEqual(['./docs/a.ts']))\n`,
            'typed.test.ts': `${test}const found = import.meta.glob<object>(\n  './docs/*.ts',\n)\ntest('typed', () => expect(Object.keys(found)).toEqual(['./docs/a.ts']))\n`,
            'src/names.ts': '/** A folder `import.meta.glob` finds is listed by Vite. */\nexport const value = 1\n',
            'names.test.ts': `${test}import { value } from './src/names.ts'\ntest('names', () => expect(value).toBe(1))\n`,
          })
          const first = yield* runVitest({ context: repo.context, filters: [] })
          assert.deepStrictEqual([first.failed, first.ran, first.stored], [[], 3, 3], first.notes.join(' | '))
          assert.deepStrictEqual(yield* missing(repo.context), [])

          yield* repo.write('docs/b.ts', 'export {}\n')
          assert.deepStrictEqual(yield* missing(repo.context), ['calls.test.ts', 'typed.test.ts'])
        }),
      ).pipe(Effect.provide(layer)),
    // A real Vitest run.
    120_000,
  )

  it.effect(
    'leave out a quarantined file and one of another project somebody names, and still call an unreported one red',
    () =>
      Effect.scoped(
        Effect.gen(function* () {
          const quarantine = (file: string) => ({ 'tooling/quarantine/quarantine.json': JSON.stringify({ entries: [{ file }] }) })
          const plain = { 'plain.test.ts': lanes['plain.test.ts'], 'later.test.ts': lanes['plain.test.ts'] }
          const repo = yield* fixture({ ...plain, ...quarantine('later.test.ts') })
          const both = yield* runVitest({ context: repo.context, filters: ['plain.test.ts', 'later.test.ts'] })
          assert.deepStrictEqual([both.failed, both.unhandled, both.files, both.ran], [[], 0, 1, 1])
          const alone = yield* runVitest({ context: repo.context, filters: ['later.test.ts'] })
          assert.deepStrictEqual([alone.failed, alone.unhandled, alone.files, alone.ran], [[], 0, 0, 0])

          // Another project's file by its folder, although its name has no `.system`.
          const elsewhere = ['poc/interop/test/pipe.test.ts', 'verification/bench/speed/one.test.ts']
          for (const file of elsewhere) yield* repo.write(file, lanes['plain.test.ts'])
          yield* sh(repo.root, 'git', ['add', '.'])
          const said: Array<string> = []
          const heard: Console.Console = Object.assign(Object.create(globalThis.console), {
            log: (...parts: ReadonlyArray<unknown>) => void said.push(parts.join(' ')),
          })
          const filters = ['plain.test.ts', ...elsewhere, 'later.test.ts']
          const others = yield* runVitest({ context: repo.context, filters }).pipe(Effect.provideService(Console.Console, heard))
          assert.deepStrictEqual([others.failed, others.unhandled, others.files], [[], 0, 1])
          assert.isTrue(ShardPlan.complete({ log: said.join('\n'), expected: filters.length }), 'a shard given these files has ended, not broken off')

          // Not collected and not quarantined: nobody decided to leave it out.
          yield* repo.write('nested/lost.test.ts', lanes['plain.test.ts'])
          yield* sh(repo.root, 'git', ['add', '.'])
          const lost = yield* runVitest({ context: repo.context, filters: ['plain.test.ts', 'nested/lost.test.ts'] })
          assert.deepStrictEqual(lost.failed, ['nested/lost.test.ts'])
        }),
      ).pipe(Effect.provide(layer)),
    // Two real Vitest runs.
    120_000,
  )

  it.effect(
    'outlive an edit of the quarantine list, which only chooses files, unless the test itself loads or reads it',
    () =>
      Effect.scoped(
        Effect.gen(function* () {
          const list = 'tooling/quarantine/quarantine.json'
          const holding = (...files: ReadonlyArray<string>) => `${JSON.stringify({ entries: files.map(file => ({ file })) })}\n`
          const entries = `import list from './quarantine.json' with { type: 'json' }\nexport const files: ReadonlyArray<string> = list.entries.map(entry => entry.file)\n`
          const repo = yield* fixture({
            [list]: holding('flaky.test.ts'),
            'tooling/quarantine/entries.ts': entries,
            'vitest.config.ts': `import { defineConfig } from 'vitest/config'
import { files } from './tooling/quarantine/entries.ts'
const setupFiles = process.env.NOTRECODE_TRACE_READS === '1' ? ['./tooling/vitest/trace-reads.ts'] : []
export default defineConfig({
  cacheDir: 'node_modules/.vitest',
  test: { experimental: { recordDependencies: true }, projects: [{ test: { name: 'unit', isolate: false, pool: 'threads', maxWorkers: 1, setupFiles, include: ['*.test.ts'], exclude: files } }] },
})
`,
            'plain.test.ts': lanes['plain.test.ts'],
            'flaky.test.ts': lanes['plain.test.ts'],
            'loads.test.ts': `import { expect, test } from 'vitest'\nimport { files } from './tooling/quarantine/entries.ts'\ntest('loads the list', () => expect(files.length).toBe(1))\n`,
            'reads.test.ts': `${imports}test('reads the list', async () => expect(JSON.parse(await read('${list}')).entries.length).toBe(1))\n`,
          })
          const first = yield* runVitest({ context: repo.context, filters: [] })
          assert.deepStrictEqual([first.failed, first.stored], [[], 3], first.notes.join(' | '))
          assert.deepStrictEqual(yield* missing(repo.context), [], 'the clean passes are stored and served')

          yield* repo.write(list, holding('flaky.test.ts', 'gone.test.ts'))
          assert.deepStrictEqual(yield* missing(repo.context), ['loads.test.ts', 'reads.test.ts'], 'the list grew')
          yield* repo.write(list, holding('flaky.test.ts'))
          yield* repo.write('tooling/quarantine/entries.ts', `${entries}// how the list is read\n`)
          assert.deepStrictEqual(yield* missing(repo.context), ['loads.test.ts', 'plain.test.ts', 'reads.test.ts'], 'the module the config imports')
        }),
      ).pipe(Effect.provide(layer)),
    // One real Vitest run and four tree reads.
    120_000,
  )

  it.effect(
    'from before a quarantine never answer for the released file, and the one it earns after its release does',
    () =>
      Effect.scoped(
        Effect.gen(function* () {
          const list = 'tooling/quarantine/quarantine.json'
          const holding = (...files: ReadonlyArray<string>) => `${JSON.stringify({ entries: files.map(file => ({ file })) })}\n`
          const repo = yield* fixture({ [list]: holding(), 'plain.test.ts': lanes['plain.test.ts'], 'flaky.test.ts': lanes['plain.test.ts'] })
          const { context } = repo
          const land = (title: string, ...files: ReadonlyArray<string>) =>
            Effect.andThen(repo.write(list, holding(...files)), sh(repo.root, 'git', ['-c', 'user.email=t@t', '-c', 'user.name=t', 'commit', '-qam', title]))
          const first = yield* runVitest({ context, filters: [] })
          assert.deepStrictEqual([first.failed, first.stored], [[], 2], first.notes.join(' | '))
          yield* land('another file is listed', 'gone.test.ts')
          assert.deepStrictEqual(yield* missing(context), [], 'the entry of another file')

          yield* land('listed', 'gone.test.ts', 'flaky.test.ts')
          yield* repo.write(list, holding('gone.test.ts'))
          assert.deepStrictEqual(yield* missing(context), ['flaky.test.ts'], 'released, not committed yet')
          yield* land('released', 'gone.test.ts')
          assert.deepStrictEqual(yield* missing(context), ['flaky.test.ts'], 'released')
          const again = yield* runVitest({ context, filters: [] })
          assert.deepStrictEqual([again.failed, again.ran, again.stored], [[], 1, 1], again.notes.join(' | '))
          yield* land('another file is released')
          assert.deepStrictEqual(yield* missing(context), [], 'its pass from after the release')

          yield* land('listed again', 'flaky.test.ts')
          yield* land('released again')
          assert.deepStrictEqual(yield* missing(context), ['flaky.test.ts'], 'the pass between two quarantines')

          // No history, so nobody can say what was released: nothing stored is served.
          const fs = yield* FileSystem.FileSystem
          const cloned = Effect.fn('clone')(function* (...depth: ReadonlyArray<string>) {
            const cwd = `${yield* fs.makeTempDirectoryScoped({ prefix: 'notrecode-unit-clone-' })}/repo`
            yield* sh('/', 'git', ['clone', '-q', ...depth, `file://${repo.root}`, cwd])
            yield* fs.symlink(`${repo.root}/node_modules`, `${cwd}/node_modules`)

            return { ...context, cwd }
          })
          assert.deepStrictEqual(yield* missing(yield* cloned()), ['flaky.test.ts'], 'a whole clone')
          assert.deepStrictEqual(yield* missing(yield* cloned('--depth', '1')), ['flaky.test.ts', 'plain.test.ts'], 'a shallow clone')

          // What a landing gate's helper holds: the files in the index, and no commit at all.
          const shipped = yield* cloned()
          yield* sh(shipped.cwd, 'git', ['update-ref', '-d', 'HEAD'])
          assert.deepStrictEqual(yield* missing(shipped), ['flaky.test.ts', 'plain.test.ts'], 'a checkout without a commit')
        }),
      ).pipe(Effect.provide(layer)),
    // Two real Vitest runs and nine tree reads.
    120_000,
  )

  // The live clock: a path git does not track is compared with the time the run started.
  it.live(
    'are not served across platforms, toolchain files, environments or signers',
    () =>
      Effect.scoped(
        Effect.gen(function* () {
          const repo = yield* fixture({ ...sources, ...lanes })
          yield* runLanes(repo.context)
          assert.deepStrictEqual(yield* missing(repo.context), unseen, 'every pass that can be kept is served')
          const host = yield* Host
          const elsewhere = Layer.succeed(Host, { ...host, platform: host.platform === 'linux' ? 'darwin' : 'linux' })
          assert.deepStrictEqual(yield* missing(repo.context).pipe(Effect.provide(elsewhere)), all, 'a macOS pass is not a Linux pass')
          assert.deepStrictEqual(yield* missing({ ...repo.context, environment: { TZ: 'Asia/Tokyo' } }), all)
          // `toLocaleString` answers "1,234.5" under one of these and "1.234,5" under another (served wrongly, 2026-12-25).
          for (const name of ['LANG', 'LANGUAGE', 'LC_ALL', 'LC_NUMERIC'])
            assert.deepStrictEqual(yield* missing({ ...repo.context, environment: { [name]: 'de_DE.UTF-8' } }), all, name)
          const stranger = yield* Stores.generateSigner()
          assert.deepStrictEqual(yield* missing({ ...repo.context, trusted: { keys: [{ name: 'ci', publicKey: stranger.publicKey }] } }), all)
          yield* repo.write('tooling/vitest/trace-reads.ts', 'export {}\n')
          assert.deepStrictEqual(yield* missing(repo.context), all, 'a pass earned under one tracer is not one under another')
        }),
      ).pipe(Effect.provide(layer)),
    120_000,
  )

  it.effect(
    'stay in their checkout unless the run installed for itself',
    () =>
      Effect.scoped(
        Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem
          const path = yield* Path.Path
          const file = 'imported.test.ts'
          const repo = yield* fixture({
            [file]: `import { expect, test } from 'vitest'\nimport { value } from 'fake'\ntest('needs the patch', () => expect(value).toBe('patched'))\n`,
          })
          const other = yield* repo.another
          const store = 'node_modules/.pnpm/fake@1.0.0/node_modules/fake'
          for (const [checkout, value] of [
            [repo, 'patched'],
            [other, 'published'],
          ] as const) {
            yield* checkout.write(`${store}/package.json`, '{"name":"fake","version":"1.0.0","type":"module","exports":"./index.js"}\n')
            yield* checkout.write(`${store}/index.js`, `export const value = '${value}'\n`)
            yield* fs.symlink('.pnpm/fake@1.0.0/node_modules/fake', path.join(checkout.root, 'node_modules/fake'))
          }
          // Same tracked bytes and same lockfile in both; only the first one's package was edited by hand.
          const here: CacheContext = { ...repo.context, trust: 'any', frozenInstall: false }
          const there: CacheContext = { ...here, cwd: other.root }
          const patched = yield* runVitest({ context: here, filters: [] })
          assert.deepStrictEqual([patched.failed, patched.stored], [[], 1], patched.notes.join(' | '))
          assert.deepStrictEqual(yield* missing(here), [], 'its own checkout is served')
          assert.deepStrictEqual(yield* missing(there), [file], 'another checkout is not')
          assert.deepStrictEqual(yield* missing({ ...there, frozenInstall: true }), [file], 'nor a frozen install')
          assert.deepStrictEqual(yield* missing({ ...repo.context, cwd: other.root }), [file], 'nor a gate')
          const red = yield* runVitest({ context: there, filters: [] })
          assert.deepStrictEqual([...red.failed], [file], 'and there it is red')
          assert.deepStrictEqual(yield* missing(here), [], 'a red stays in its checkout too')

          // A folder installed again at the same path is another installation.
          yield* fs.rename(path.join(repo.root, 'node_modules'), path.join(repo.root, 'ignored'))
          yield* fs.copy(path.join(repo.root, 'ignored'), path.join(repo.root, 'node_modules'))
          assert.deepStrictEqual(yield* missing(here), [file])

          // The claim alone is what shares it: a run that says it installed for itself is believed.
          yield* runVitest({ context: { ...here, frozenInstall: true }, filters: [] })
          assert.deepStrictEqual(yield* missing({ ...there, frozenInstall: true }), [])
          assert.deepStrictEqual(yield* missing(there), [file], 'where it went red, the red counts')
        }),
      ).pipe(Effect.provide(layer)),
    // Three real Vitest runs over one file.
    120_000,
  )

  it.effect(
    'end when an import resolves elsewhere, though no file the test loaded changed',
    () =>
      Effect.scoped(
        Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem
          const path = yield* Path.Path
          const repo = yield* workspace
          const first = yield* runVitest({ context: repo.context, filters: [] })
          assert.deepStrictEqual([first.failed, first.stored], [[], 2], first.notes.join(' | '))
          const gate = { ...repo.context, cwd: (yield* repo.another).root }
          assert.deepStrictEqual(yield* missing(gate), [], 'the clean pass is stored and served')

          const both = ['exported.test.ts', 'plain.test.ts']
          const faults: ReadonlyArray<readonly [string, string | undefined, string, ReadonlyArray<string>]> = [
            ['packages/lib/package.json', libManifest('./src/other.ts'), 'the export points at another file', ['exported.test.ts']],
            ['packages/lib/package.json', '{"name":"@notrecode/lib","type":"module"}\n', 'the export is gone', ['exported.test.ts']],
            ['packages/lib/src/package.json', '{"type":"commonjs"}\n', 'a nearer manifest appeared', ['exported.test.ts']],
            ['packages/unused/package.json', '{"name":"@notrecode/unused","exports":{}}\n', 'a package no test reaches', []],
            ['tsconfig.base.json', '{"compilerOptions":{"paths":{"@notrecode/lib/value":["./packages/lib/src/other.ts"]}}}\n', 'a compiler option', both],
            ['tsconfig.json', '{"extends":"./tsconfig.base.json","include":["more"]}\n', 'only which files tsc checks', []],
            ['pnpm-workspace.yaml', 'packages:\n  - packages/*\nshamefullyHoist: true\n', 'how pnpm lays packages out', both],
            ['.npmrc', 'node-linker=hoisted\n', 'the same in npm settings', both],
          ]
          for (const [file, text, what, expected] of faults) {
            const at = path.join(gate.cwd, file)
            const before = yield* Effect.option(fs.readFileString(at))
            yield* fs.writeFileString(at, text ?? '')
            assert.deepStrictEqual(yield* missing(gate), expected, what)
            if (before._tag === 'Some') yield* fs.writeFileString(at, before.value)
            else yield* fs.remove(at)
          }
          assert.deepStrictEqual(yield* missing(gate), [], 'every fault was taken back')
        }),
      ).pipe(Effect.provide(layer)),
    // One real Vitest run and ten tree reads.
    120_000,
  )

  it.effect(
    'outlive a new script or description of a package, unless the test read its manifest itself',
    () =>
      Effect.scoped(
        Effect.gen(function* () {
          const manifest = (more: Readonly<Record<string, Schema.Json>>) =>
            `${JSON.stringify({ name: '@notrecode/lib', type: 'module', description: 'one', ...more })}\n`
          const reading = (how: string) =>
            `${imports}import { createRequire } from 'node:module'\ntest('reads the manifest', async () => expect((${how}).description).toBe('one'))\n`
          const readers = {
            'by-import.test.ts': reading(`(await import('./packages/lib/package.json')).default`),
            'by-read.test.ts': reading(`JSON.parse(await read('packages/lib/package.json'))`),
            'by-require.test.ts': reading(`createRequire(import.meta.url)('./packages/lib/package.json')`),
          }
          const repo = yield* fixture({
            'packages/lib/package.json': manifest({}),
            'packages/lib/src/value.ts': 'export const value = 1\n',
            'loads.test.ts': `import { expect, test } from 'vitest'\nimport { value } from './packages/lib/src/value.ts'\ntest('loads', () => expect(value).toBe(1))\n`,
            ...readers,
          })
          const first = yield* runVitest({ context: repo.context, filters: [] })
          assert.deepStrictEqual([first.failed, first.stored], [[], 4], first.notes.join(' | '))
          const gate = yield* repo.another
          const context = { ...repo.context, cwd: gate.root }
          const every = [...Struct.keys(readers), 'loads.test.ts']
          const changes: ReadonlyArray<readonly [string, Readonly<Record<string, Schema.Json>>, ReadonlyArray<string>]> = [
            ['nothing', {}, []],
            ['its description', { description: 'two' }, Struct.keys(readers)],
            ['a script', { scripts: { build: 'one' } }, Struct.keys(readers)],
            ['an export', { exports: { './value': './src/value.ts' } }, every],
            ['the version of a dependency', { dependencies: { effect: '1.0.0' } }, every],
          ]
          for (const [what, more, expected] of changes) {
            yield* gate.write('packages/lib/package.json', manifest(more))
            assert.deepStrictEqual(yield* missing(context), expected, what)
          }
        }),
      ).pipe(Effect.provide(layer)),
    // One real Vitest run and six tree reads.
    120_000,
  )

  it.effect(
    'are red where the export moved, also when Vitest compiled the importer before',
    () =>
      Effect.scoped(
        Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem
          const path = yield* Path.Path
          const repo = yield* workspace
          // No verdict store in either run: what is left is Vitest's own cache of compiled modules.
          const context: CacheContext = { ...repo.context, read: false }
          const first = yield* runVitest({ context, filters: [] })
          assert.deepStrictEqual([first.failed, first.ran], [[], 2], first.notes.join(' | '))
          assert.isAbove((yield* fs.readDirectory(path.join(repo.root, 'node_modules/.vitest-cache'))).length, 2, 'the modules were kept')
          yield* repo.write('packages/lib/package.json', libManifest('./src/other.ts'))
          const second = yield* runVitest({ context, filters: [] })
          assert.deepStrictEqual([[...second.failed], second.ran], [['exported.test.ts'], 2])
        }),
      ).pipe(Effect.provide(layer)),
    // Two real Vitest runs.
    120_000,
  )

  it.live(
    'end with one red on main: the next gate runs the file, on the host that earned the pass and on the one that copied it',
    () =>
      Effect.scoped(
        Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem
          const path = yield* Path.Path
          const home = yield* fs.makeTempDirectoryScoped({ prefix: 'notrecode-void-' })
          const file = 'machine.test.ts'
          // The wrong pass: this test loads what decides it with a call of Node's own that no trace sees.
          const machine = path.join(home, 'machine.txt')
          yield* fs.writeFileString(machine, 'MACHINE_STATE=good')
          const repo = yield* fixture({
            [file]: `import { expect, test } from 'vitest'\ntest('the machine is good', () => {\n  process.loadEnvFile(${JSON.stringify(machine)})\n  expect(process.env.MACHINE_STATE).toBe('good')\n})\n`,
            'fine.test.ts': `import { expect, test } from 'vitest'\ntest('fine', () => expect(1).toBe(1))\n`,
          })
          const local = (name: string) => Stores.localStore(path.join(home, name))
          const earner: CacheContext = { ...repo.context, stores: [local('earner')] }
          const copier: CacheContext = { ...repo.context, stores: [local('copier'), { ...local('earner'), local: false, put: () => Effect.succeed(false) }] }
          const first = yield* runVitest({ context: earner, filters: [] })
          assert.deepStrictEqual([first.failed, first.stored], [[], 2], first.notes.join(' | '))
          yield* fs.writeFileString(machine, 'MACHINE_STATE=bad')
          assert.deepStrictEqual(yield* missing(earner), [], 'the wrong pass is served')
          assert.deepStrictEqual(yield* missing(copier), [], 'and copied by the other host')

          // What main-check sends each host, run by a real shell over that host's own cache settings.
          const voidOn = (store: string, at: number) =>
            Effect.gen(function* () {
              const item = { host: store, file, at }
              const lines = yield* PassVoids.linesOf([item])
              yield* fs.writeFileString(path.join(home, 'cache.env'), `NOTRECODE_CACHE_DIR=${path.join(home, store)}\n`)
              yield* fs.writeFileString(path.join(home, 'lines'), lines.stdin)
              yield* fs.writeFileString(
                path.join(home, 'send.sh'),
                `LANDER_CACHE_ENV=${path.join(home, 'cache.env')}\n{\n${PassVoids.script}\n} <${path.join(home, 'lines')} >${path.join(home, 'answer')}\n`,
              )
              yield* sh(home, 'bash', ['send.sh'])
              assert.deepStrictEqual(lines.unproven(yield* fs.readFileString(path.join(home, 'answer'))), [], 'the host reads the void back')
              assert.deepStrictEqual(lines.unproven(''), [item], 'silence proves nothing')
            })
          const now = yield* Clock.currentTimeMillis
          yield* voidOn('earner', now)
          assert.deepStrictEqual(yield* missing(earner), [file], 'only the red file runs again')
          assert.deepStrictEqual(yield* missing(copier), [], 'a void holds on the host it was written on')
          yield* voidOn('copier', now)
          assert.deepStrictEqual(yield* missing(copier), [file], 'the copy keeps its own time, so the void covers it')
          const gate = yield* runVitest({ context: copier, filters: [] })
          assert.deepStrictEqual([gate.failed, gate.hits, gate.ran], [[file], 1, 1], 'the next gate runs it and is red')

          // Two clocks: a pass newer than the void by less than the margin stays ended.
          yield* voidOn('earner', now - 4 * 60_000)
          assert.deepStrictEqual(yield* missing(earner), [file])
          yield* voidOn('earner', now - 6 * 60_000)
          assert.deepStrictEqual(yield* missing(earner), [], 'a pass clearly newer than the void is served')
        }),
      ).pipe(Effect.provide(layer)),
    // Two real Vitest runs over two small files.
    120_000,
  )

  // The run compares its start with file times on disk, so this one needs the real clock.
  it.live(
    'are not kept from a run that proves too little',
    () =>
      Effect.scoped(
        Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem
          const path = yield* Path.Path
          const outside = yield* fs.makeTempFileScoped()
          const repo = yield* fixture({
            'data/moves.txt': 'one\n',
            'retried.test.ts': `import { expect, test } from 'vitest'\nlet runs = 0\ntest('second time lucky', { retry: 1 }, () => expect(++runs).toBe(2))\n`,
            'ignored.test.ts': `${imports}test('reads an ignored file', async () => expect(await read('ignored/state.txt')).toBe('x'))\n`,
            'rebuilt.test.ts': `${imports}test('edits a file git ignores', async () => {\n  await read('ignored/moves.txt')\n  await run(Effect.flatMap(FileSystem.FileSystem, fs => fs.writeFileString('ignored/moves.txt', 'two')))\n})\n`,
            'deleted.test.ts': `${imports}test('deletes a file git ignores', async () => {\n  await read('ignored/goes.txt')\n  await run(Effect.flatMap(FileSystem.FileSystem, fs => fs.remove('ignored/goes.txt')))\n})\n`,
            'replaced.test.ts': `${imports}test('replaces a file git ignores and keeps its time', async () => {\n  await read('ignored/swaps.txt')\n  await run(\n    Effect.gen(function* () {\n      const fs = yield* FileSystem.FileSystem\n      yield* fs.writeFileString('ignored/swaps.txt', 'two')\n      yield* fs.utimes('ignored/swaps.txt', 1_700_000_000, 1_700_000_000)\n    }),\n  )\n})\n`,
            'built.test.ts': `${imports}test('lists a folder git ignores', async () => {\n  const names = await run(Effect.flatMap(FileSystem.FileSystem, fs => fs.readDirectory('ignored/built')))\n  expect(names).toEqual(['one.txt'])\n})\n`,
            'away.test.ts': `${imports}test('reads through an installed link that leaves', async () => expect(await read('pkg/node_modules/away/one.txt')).toBe('one'))\n`,
            'away-folder.test.ts': `${imports}test('lists through an installed link that leaves', async () => expect(await list('pkg/node_modules/away')).toEqual(['one.txt']))\n`,
            'installed.test.ts': `${imports}test('reads an installed package', async () => expect(await read('pkg/node_modules/fake/index.txt')).toBe('one'))\n`,
            'workspace.test.ts': `${imports}test('reads a source through a workspace link', async () => expect(await read('pkg/node_modules/own/still.txt')).toBe('one'))\n`,
            'data/still.txt': 'one',
            // `pkg/node_modules` holds the installed package `fake`, `tool` and `own`, a workspace link back to `data`.
            'folder.test.ts': `${imports}test('lists installed packages', async () => expect((await list('pkg/node_modules')).length).toBeGreaterThan(0))\n`,
            'repacked.test.ts': `${imports}test('edits an installed package', async () => {\n  await read('pkg/node_modules/tool/index.txt')\n  await run(Effect.flatMap(FileSystem.FileSystem, fs => fs.writeFileString('pkg/node_modules/tool/index.txt', 'two')))\n})\n`,
            'workspace-folder.test.ts': `${imports}test('lists sources through a workspace link', async () => expect((await list('pkg/node_modules/own')).length).toBe(2))\n`,
            // One test of two ran and Vitest exits 0: a tool the host lacks looks the same.
            'partly.test.ts': `import { expect, test } from 'vitest'\ntest('runs', () => expect(1).toBe(1))\ntest.skipIf(process.version !== '')('needs a tool', () => expect(1).toBe(2))\n`,
            'skipped.test.ts': `import { test } from 'vitest'\ntest.skip('later', () => {})\n`,
            'moves.test.ts': `${imports}test('edits its input', async () => {\n  await read('data/moves.txt')\n  await run(Effect.flatMap(FileSystem.FileSystem, fs => fs.writeFileString('data/moves.txt', 'two')))\n})\n`,
            'signer.test.ts': `import { expect, test } from 'vitest'\ntest('sees no signing key', () => expect(Object.keys(process.env).filter(name => name.startsWith('NOTRECODE_CACHE_') && name !== 'NOTRECODE_CACHE_VERDICTS')).toEqual([]))\n`,
            'load.test.ts': `import { expect, test } from 'vitest'\n// Node reads this file itself, out of the recorder's sight.\ntest('depends on the machine', () => {\n  process.loadEnvFile(${JSON.stringify(outside)})\n  expect(process.env.MACHINE_LOAD).toBe(undefined)\n})\n`,
          })
          yield* repo.write('ignored/state.txt', 'x')
          yield* repo.write('ignored/moves.txt', 'one')
          yield* repo.write('ignored/goes.txt', 'one')
          yield* repo.write('ignored/swaps.txt', 'one')
          yield* fs.utimes(path.join(repo.root, 'ignored/swaps.txt'), 1_700_000_000, 1_700_000_000)
          yield* repo.write('ignored/built/one.txt', 'one')
          yield* fs.symlink(path.dirname(outside), path.join(repo.root, 'away'))
          yield* fs.makeDirectory(path.join(repo.root, 'pkg/node_modules'), { recursive: true })
          yield* repo.write(fake, 'one')
          yield* repo.write(fake.replaceAll('fake', 'tool'), 'one')
          yield* fs.symlink('../../node_modules/.pnpm/tool@1.0.0/node_modules/tool', path.join(repo.root, 'pkg/node_modules/tool'))
          yield* fs.symlink('../../node_modules/.pnpm/fake@1.0.0/node_modules/fake', path.join(repo.root, 'pkg/node_modules/fake'))
          yield* fs.symlink('../../data', path.join(repo.root, 'pkg/node_modules/own'))
          const elsewhere = yield* fs.makeTempDirectoryScoped()
          yield* fs.writeFileString(path.join(elsewhere, 'one.txt'), 'one')
          yield* fs.symlink(elsewhere, path.join(repo.root, 'pkg/node_modules/away'))
          yield* repo.write(
            'leaves.test.ts',
            `${imports}test('leaves through a link', async () => expect(await read(${JSON.stringify(`away/${path.basename(outside)}`)})).toBe(''))\n`,
          )
          const first = yield* runVitest({ context: { ...repo.context, environment: { NOTRECODE_CACHE_SIGNING_KEY: 'secret' } }, filters: [] })
          assert.deepStrictEqual([...first.failed], [])
          const unkept = [
            'away-folder.test.ts',
            'away.test.ts',
            'deleted.test.ts',
            'leaves.test.ts',
            'moves.test.ts',
            'partly.test.ts',
            'rebuilt.test.ts',
            'repacked.test.ts',
            'replaced.test.ts',
            'retried.test.ts',
            'skipped.test.ts',
          ]
          assert.deepStrictEqual(yield* missing(repo.context), unkept, first.notes.join(' | '))

          // A file git ignores, or one behind a workspace link, is in the key as it is on disk.
          yield* repo.write('ignored/state.txt', 'y')
          assert.deepStrictEqual(yield* missing(repo.context), [...unkept, 'ignored.test.ts'].sort(), 'an ignored file changed')
          const planted = yield* runVitest({ context: repo.context, filters: ['ignored.test.ts'] })
          assert.deepStrictEqual([...planted.failed], ['ignored.test.ts'], 'so its reader runs and finds the fault')
          yield* fs.remove(path.join(repo.root, 'ignored/state.txt'))
          assert.deepStrictEqual(yield* missing(repo.context), [...unkept, 'ignored.test.ts'].sort(), 'an ignored file is gone')
          yield* repo.write('ignored/state.txt', 'x')
          yield* repo.write('ignored/built/two.txt', 'two')
          assert.deepStrictEqual(yield* missing(repo.context), [...unkept, 'built.test.ts'].sort(), 'a new file in a listed folder')
          yield* fs.remove(path.join(repo.root, 'ignored/built'), { recursive: true })
          assert.deepStrictEqual(yield* missing(repo.context), [...unkept, 'built.test.ts'].sort(), 'the folder is gone, as on another host')
          yield* repo.write('ignored/built/one.txt', 'one')
          yield* repo.write('data/still.txt', 'edited')
          assert.deepStrictEqual(yield* missing(repo.context), [...unkept, 'workspace.test.ts'].sort(), 'a source behind a workspace link')
          yield* repo.write('data/still.txt', 'one')
          yield* repo.write('data/more.txt', 'one')
          assert.deepStrictEqual(yield* missing(repo.context), [...unkept, 'workspace-folder.test.ts'].sort(), 'a source more behind a workspace link')
          yield* fs.remove(path.join(repo.root, 'data/more.txt'))

          // The lockfile is the same in each case below; what is on disk is not.
          yield* repo.write(fake, 'edited')
          assert.deepStrictEqual(yield* missing(repo.context), [...unkept, 'installed.test.ts'].sort(), 'an edited package')
          yield* fs.remove(path.join(repo.root, fake))
          assert.deepStrictEqual(yield* missing(repo.context), [...unkept, 'installed.test.ts'].sort(), 'a package a stopped install left empty')
          yield* repo.write(fake, 'one')
          yield* fs.makeDirectory(path.join(repo.root, 'pkg/node_modules/.vite'))
          assert.deepStrictEqual(yield* missing(repo.context), [...unkept, 'folder.test.ts'].sort(), 'a folder a tool added')
          yield* fs.remove(path.join(repo.root, 'pkg/node_modules/.vite'), { recursive: true })
          yield* fs.remove(path.join(repo.root, 'pkg/node_modules/fake'))
          assert.deepStrictEqual(yield* missing(repo.context), [...unkept, 'folder.test.ts', 'installed.test.ts'].sort(), 'a package never linked')
          yield* fs.symlink('../../node_modules/.pnpm/fake@1.0.0/node_modules/fake', path.join(repo.root, 'pkg/node_modules/fake'))
          assert.deepStrictEqual(yield* missing(repo.context), unkept, 'the installation as it was')

          // The same inputs go red once: the pass stops counting, here and for everyone who shares the store.
          yield* fs.writeFileString(outside, 'MACHINE_LOAD=busy')
          const audit = yield* runVitest({ context: { ...repo.context, read: false }, filters: ['load.test.ts'] })
          assert.deepStrictEqual([...audit.failed], ['load.test.ts'])
          yield* fs.writeFileString(outside, '')
          assert.deepStrictEqual(yield* missing(repo.context), [...unkept, 'load.test.ts'].sort())
        }),
      ).pipe(Effect.provide(layer)),
    120_000,
  )

  // Another process puts older folders in place while the tests run, so this one needs the real clock too.
  it.live(
    'count the way to a file git ignores, and the names git ignores in a folder it tracks',
    () =>
      Effect.scoped(
        Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem
          const path = yield* Path.Path
          // The two sides meet in a folder no trace counts.
          const meet = 'node_modules/.meet'
          const reading = (name: string) => `${imports}test('${name}', async () => {
  await read('ignored/${name}/now/one.txt')
  await run(Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem
    yield* fs.writeFileString('${meet}/${name}-read', '')
    while (!(yield* fs.exists('${meet}/${name}-swapped'))) yield* Effect.sleep(5)
  }))
})
`
          const repo = yield* fixture({
            '.gitignore': 'node_modules\nignored\n*.made\n.runtime\n',
            'docs/deep/one.md': 'one',
            'still.test.ts': `${imports}test('still', async () => { await read('ignored/still/now/one.txt') })\n`,
            'swapped.test.ts': reading('swapped'),
            'retargeted.test.ts': reading('retargeted'),
            'behind.test.ts': reading('behind'),
            // Neither file was ever there. The test makes a folder of its own beside them, in a folder git tracks.
            'asked.test.ts': `${imports}test('asked', async () => {
  await read('pkg/none.json').catch(() => 'none')
  await run(Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem
    yield* fs.makeDirectory('pkg/.runtime/own', { recursive: true })
    yield* fs.writeFileString('pkg/.runtime/own/one.txt', 'one')
    yield* fs.remove('pkg/.runtime/own', { recursive: true })
  }))
  await read('pkg/.runtime/own/one.txt').catch(() => 'none')
})\n`,
            // The build left it, and it goes while the test runs.
            'went.test.ts': reading('went').replace('ignored/went/now/one.txt', 'pkg/went.made'),
            // Nothing is there when it asks; another process puts it there while the test runs, and it stays.
            'came.test.ts': reading('came').replace("await read('ignored/came/now/one.txt')", "await read('pkg/came.made').catch(() => 'none')"),
            'pkg/one.md': 'one',
            'scratch.test.ts': `${imports}test('scratch', async () => { await list('lists/.runtime') })\n`,
            'lists/one.md': 'one',
            'names.test.ts': `${imports}test('names', async () => { await list('docs') })\n`,
            'walk.test.ts': `${imports}test('walk', async () => { await run(Effect.flatMap(FileSystem.FileSystem, fs => fs.readDirectory('docs', { recursive: true }))) })\n`,
          })
          const meets = path.join(repo.root, meet)
          yield* fs.makeDirectory(meets)
          const at = (name: string) => path.join(repo.root, 'ignored', name)
          for (const name of ['still/first', 'swapped/now', 'retargeted/first', 'behind/real/first']) yield* repo.write(`ignored/${name}/one.txt`, 'one')
          for (const name of ['swapped', 'retargeted', 'behind/real']) yield* repo.write(`ignored/${name}/next/one.txt`, 'two')
          yield* fs.symlink('first', at('still/now'))
          yield* fs.symlink('first', at('retargeted/now'))
          yield* fs.symlink('real/first', at('behind/now'))
          const swap = (name: string, change: Effect.Effect<void, unknown>) =>
            fs
              .exists(path.join(meets, `${name}-read`))
              .pipe(
                Effect.repeat({ schedule: Schedule.spaced('5 millis'), until: there => there }),
                Effect.andThen(change),
                Effect.andThen(fs.writeFileString(path.join(meets, `${name}-swapped`), '')),
                Effect.forkScoped,
              )
          yield* repo.write('pkg/went.made', 'one')
          yield* repo.write('lists/.runtime/one.txt', 'one')
          yield* swap('came', repo.write('pkg/came.made', 'one'))
          yield* swap('went', fs.remove(path.join(repo.root, 'pkg/went.made')))
          yield* swap('swapped', Effect.andThen(fs.rename(at('swapped/now'), at('swapped/before')), fs.rename(at('swapped/next'), at('swapped/now'))))
          yield* swap('retargeted', Effect.andThen(fs.remove(at('retargeted/now')), fs.symlink('next', at('retargeted/now'))))
          yield* swap(
            'behind',
            Effect.andThen(fs.rename(at('behind/real/first'), at('behind/real/before')), fs.rename(at('behind/real/next'), at('behind/real/first'))),
          )
          const first = yield* runVitest({ context: repo.context, filters: [] })
          assert.deepStrictEqual([...first.failed], [])
          const unkept = ['behind.test.ts', 'came.test.ts', 'retargeted.test.ts', 'swapped.test.ts', 'went.test.ts']
          assert.deepStrictEqual(yield* missing(repo.context), unkept, first.notes.join(' | '))

          yield* repo.write('docs/.runtime/one.txt', 'one')
          assert.deepStrictEqual(yield* missing(repo.context), unkept, 'the scratch folder of another test')
          yield* repo.write('lists/.runtime/two.txt', 'one')
          assert.deepStrictEqual(yield* missing(repo.context), [...unkept, 'scratch.test.ts'].sort(), 'a scratch folder the test lists itself')
          yield* fs.remove(path.join(repo.root, 'lists/.runtime/two.txt'))
          yield* repo.write('docs/one.made', 'one')
          assert.deepStrictEqual(yield* missing(repo.context), [...unkept, 'names.test.ts', 'walk.test.ts'].sort(), 'an ignored file in a tracked folder')
          yield* fs.remove(path.join(repo.root, 'docs/one.made'))
          yield* repo.write('docs/deep/ignored/one.txt', 'one')
          assert.deepStrictEqual(yield* missing(repo.context), [...unkept, 'walk.test.ts'].sort(), 'only a walk sees the folders below')
          const walk = yield* runVitest({ context: repo.context, filters: ['walk.test.ts'] })
          assert.deepStrictEqual(yield* missing(repo.context), unkept, walk.notes.join(' | '))
          yield* repo.write('docs/deep/ignored/two.txt', 'one')
          assert.deepStrictEqual(yield* missing(repo.context), [...unkept, 'walk.test.ts'].sort(), 'a name more in the ignored folder')
        }),
      ).pipe(Effect.provide(layer)),
    120_000,
  )

  // A build beside the tests writes while they run, so this one needs the real clock too.
  it.effect(
    'keep a pass beside an earlier file of the worker that loaded its own scratch module, unless they load one too',
    () =>
      Effect.scoped(
        Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem
          const path = yield* Path.Path
          const behind = yield* fs.realPath(yield* fs.makeTempDirectoryScoped({ prefix: 'notrecode-unit-made-' }))
          // Named through a link, as `/var` leads to `/private/var` on macOS.
          const outside = path.join(yield* fs.makeTempDirectoryScoped({ prefix: 'notrecode-unit-link-' }), 'link')
          yield* fs.symlink(behind, outside)
          // One worker runs the largest file first: `made` and `left` before the rest.
          const larger = `// ${'larger '.repeat(600)}\n`
          const loads = (loader: string, name: string, ends: string) => `${imports}import { load } from './src/${loader}.ts'
test('loads a module it wrote', async () => {
  const made = '${outside}/${name}/made.ts'
  await run(Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem
    yield* fs.makeDirectory('${outside}/${name}', { recursive: true })
    yield* fs.writeFileString(made, 'export const made = 1\\n')
  }))
  expect((await load(made)).made).toBe(1)
  ${ends}
})\n`
          const removed = (name: string) => `await run(Effect.flatMap(FileSystem.FileSystem, fs => fs.remove('${outside}/${name}', { recursive: true })))`
          const uses = (loader: string) => `import { expect, test } from 'vitest'
import { load } from './src/${loader}.ts'
test('has the loader and loads nothing', () => expect(load).toBeTypeOf('function'))\n`
          const loader = 'export const load = path => import(path)\n'
          const repo = yield* fixture({
            'src/gone.ts': loader,
            'src/kept.ts': loader,
            'made.test.ts': `${loads('gone', 'gone', removed('gone'))}${larger}${larger}`,
            'left.test.ts': `${loads('kept', 'kept', '')}${larger}`,
            // It writes, loads and removes the very file `made` did.
            'again.test.ts': loads('gone', 'gone', removed('gone')),
            'uses-gone.test.ts': uses('gone'),
            // The module `left` loaded is still there: whose it is nobody can say.
            'uses-kept.test.ts': uses('kept'),
          })
          const at = (name: string) => path.relative(repo.root, path.join(behind, name, 'made.ts'))
          const outcome = yield* runVitest({ context: repo.context, filters: [] })
          assert.deepStrictEqual([...outcome.failed], [])
          assert.deepStrictEqual([...outcome.notes].sort(), [
            `again.test.ts: ${at('gone')} changed while it ran, not stored`,
            `left.test.ts: ${at('kept')} leads out of the checkout, not stored`,
            `made.test.ts: ${at('gone')} changed while it ran, not stored`,
            `uses-kept.test.ts: ${at('kept')} leads out of the checkout, not stored`,
          ])
          assert.strictEqual(outcome.stored, 1)
          assert.deepStrictEqual([...(yield* missing(repo.context))].sort(), ['again.test.ts', 'left.test.ts', 'made.test.ts', 'uses-kept.test.ts'])
        }),
      ).pipe(Effect.provide(layer)),
    60_000,
  )

  it.live(
    'say which input changed while they ran',
    () =>
      Effect.scoped(
        Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem
          const path = yield* Path.Path
          const meet = 'node_modules/.meet'
          const tests = {
            // Only the second run finds the file that makes it wait for the build.
            'waits.test.ts': `${imports}test('waits', async () => {
  await run(Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem
    if (!(yield* fs.exists('${meet}/wait'))) return
    yield* fs.writeFileString('${meet}/started', '')
    while (!(yield* fs.exists('${meet}/built'))) yield* Effect.sleep(5)
  }))
})\n`,
            'walks.test.ts': `${imports}test('walks', async () => { await run(Effect.flatMap(FileSystem.FileSystem, fs => fs.readDirectory('apps', { recursive: true }))) })\n`,
            'names.test.ts': `${imports}test('names', async () => { await list('docs') })\n`,
            'reads.test.ts': `${imports}test('reads', async () => { await read('data/notes.txt') })\n`,
          }
          const repo = yield* fixture({
            ...tests,
            '.gitignore': 'node_modules\ndist\n*.made\n',
            'apps/web/one.ts': 'one',
            'docs/one.md': 'one',
            'data/notes.txt': 'one',
          })
          const meets = path.join(repo.root, meet)
          yield* fs.makeDirectory(meets)
          yield* repo.write('apps/web/dist/chunk-one.js', 'one')
          const first = yield* runVitest({ context: repo.context, filters: [] })
          assert.deepStrictEqual(first.notes, [])
          // The edit makes each of them run again, now with an earlier pass whose inputs were looked at before the run.
          for (const [file, text] of Object.entries(tests)) yield* repo.write(file, `${text}// again\n`)
          yield* fs.writeFileString(path.join(meets, 'wait'), '')
          yield* fs
            .exists(path.join(meets, 'started'))
            .pipe(
              Effect.repeat({ schedule: Schedule.spaced('5 millis'), until: there => there }),
              Effect.andThen(fs.rename(path.join(repo.root, 'apps/web/dist/chunk-one.js'), path.join(repo.root, 'apps/web/dist/chunk-two.js'))),
              Effect.andThen(repo.write('docs/new.made', 'one')),
              Effect.andThen(repo.write('data/notes.txt', 'two')),
              Effect.andThen(fs.writeFileString(path.join(meets, 'built'), '')),
              Effect.forkScoped,
            )
          const second = yield* runVitest({ context: repo.context, filters: [] })
          assert.deepStrictEqual([...second.failed], [])
          assert.deepStrictEqual([...second.notes].sort(), [
            'names.test.ts: an input changed while it ran (docs/new.made, in its listing of docs), not stored',
            'reads.test.ts: an input changed while it ran (data/notes.txt), not stored',
            'walks.test.ts: an input changed while it ran (apps/web/dist/, in its listing of apps), not stored',
          ])
        }),
      ).pipe(Effect.provide(layer)),
    120_000,
  )

  it.effect(
    'from another pool than the project names are not kept: a test may pass in a process and fail in a thread',
    () =>
      Effect.scoped(
        Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem
          const spawner = yield* ChildProcessSpawner.ChildProcessSpawner
          // Node refuses `process.chdir` in a worker thread, so this file is green only where the pool really changed.
          const repo = yield* fixture({
            'moves.test.ts': `import { expect, test } from 'vitest'\ntest('moves', () => expect(process.chdir('.')).toBe(undefined))\n`,
          })
          const cache = yield* fs.makeTempDirectoryScoped({ prefix: 'notrecode-unit-store-' })
          const args = [`${checkout}/tooling/cache/main.ts`, 'vitest', '--frozen-install', '--root', repo.root]
          const env = {
            NOTRECODE_CACHE_DIR: cache,
            NOTRECODE_CACHE_URLS: '',
            NOTRECODE_CACHE_URL: '',
            NOTRECODE_CACHE_CONFIG: '',
            NOTRECODE_CACHE_SIGNER_FILE: '',
          }
          const run = (...more: ReadonlyArray<string>) =>
            Effect.map(spawner.exitCode(ChildProcess.make('node', [...args, ...more], { env, extendEnv: true, stdin: 'ignore' })), Number)
          assert.strictEqual(yield* run('--pool=forks'), 0, 'green in a process')
          assert.strictEqual(yield* run(), 1, 'so the next run starts it, and it is red in a thread')
        }),
      ).pipe(Effect.provide(layer)),
    // Two real Vitest runs in processes of their own.
    60_000,
  )

  it.effect(
    'are neither passes nor reds when a gate ends the run',
    () =>
      Effect.scoped(
        Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem
          const path = yield* Path.Path
          const spawner = yield* ChildProcessSpawner.ChildProcessSpawner
          const outside = yield* fs.realPath(yield* fs.makeTempDirectoryScoped({ prefix: 'notrecode-unit-cut-' }))
          yield* sh(outside, 'mkfifo', ['began', 'never'])
          const repo = yield* fixture({
            'src/value.ts': sources['src/value.ts'],
            'ends.test.ts': lanes['imports.test.ts'],
            // Without `go` its second test waits on a child that only a signal ends, and is red once that child is gone.
            // The error itself is not printed: the landing gate reads a signal in its log as a host out of memory.
            'held.test.ts': `${imports}${isThere}import { value } from './src/value.ts'
test('ends', () => expect(value).toBeGreaterThan(0))
test('needs its child to end well', async () => {
  if (isThere('${outside}/go')) return
  const child = ChildProcess.make('sh', ['-c', 'echo $$ >began; exec cat never'], { cwd: '${outside}', stdin: 'ignore' })
  expect(Number(await run(Effect.flatMap(ChildProcessSpawner.ChildProcessSpawner, spawner => spawner.exitCode(child)).pipe(Effect.orElseSucceed(() => -1))))).toBe(0)
}, 60_000)
`,
          })
          const lander = path.join(outside, 'lander.conf')
          const landQueue = path.join(checkout, 'tooling/land-queue')
          const own = ['--clone', '--wt', '--main-wt', '--gates', '--gate-logs', '--test-map', '--known-reds', '--flakes', '--gates-file', '--shard-hosts']
          yield* sh(outside, 'node', [
            path.join(landQueue, 'setup-lander.ts'),
            '--config',
            lander,
            ...own.flatMap(name => [name, path.join(outside, `lander${name}`)]),
          ])
          const env = {
            LANDER_CONFIG: lander,
            NOTRECODE_CACHE_DIR: yield* fs.makeTempDirectoryScoped({ prefix: 'notrecode-unit-store-' }),
            NOTRECODE_CACHE_URLS: '',
            NOTRECODE_CACHE_URL: '',
            NOTRECODE_CACHE_CONFIG: '',
            // No key, whatever the caller exports (a gate names its host's): an unsigned pass counts in the store it was
            // earned in, and one signed by a key nobody enrolled counts nowhere.
            NOTRECODE_CACHE_SIGNER_FILE: '',
            NOTRECODE_CACHE_SIGNED_ONLY: '',
            NOTRECODE_CACHE_SIGNER: '',
            NOTRECODE_CACHE_SIGNING_KEY: '',
          }
          const bash = (script: string) =>
            Effect.gen(function* () {
              const args = ['-c', script, '_', path.join(checkout, 'tooling/cache/main.ts'), repo.root, path.join(landQueue, 'land-git.sh'), outside]
              const child = yield* spawner.spawn(ChildProcess.make('bash', args, { env, extendEnv: true, stdin: 'ignore', stderr: 'inherit' }))

              return { said: yield* Stream.mkString(Stream.decodeText(child.stdout)), code: Number(yield* child.exitCode) }
            })
          const vitest = 'node "$1" vitest --frozen-install --root "$2"'
          const whole = bash(`${vitest} --no-read`)
          // As the gate starts and ends it: a job in its own process group, and the lander's own `kill_group`.
          const cutBy = (kill: string) =>
            bash(`LAND_SOURCE_ONLY=1 LAND_W=$2 LAND_G=$4 . "$3" || exit 90
set +e; set -m
${vitest} --no-read & p=$!
read -r child <"$4/began"
${kill}
wait $p; echo "ended $?"`)
          const again = Effect.gen(function* () {
            const { said } = yield* bash(`${vitest} --plan`)
            const line = said.split('\n').find(text => text.startsWith('{"task":"vitest"'))

            return [...Schema.decodeUnknownSync(Schema.fromJsonString(Schema.Struct({ missFiles: Schema.Array(Schema.String) })))(line).missFiles].sort()
          })
          const both = ['ends.test.ts', 'held.test.ts']
          const go = path.join(outside, 'go')

          yield* fs.writeFileString(go, '')
          assert.strictEqual((yield* whole).code, 0)
          assert.deepStrictEqual(yield* again, [], 'a run that ends stores both')

          yield* fs.remove(go)
          const same = yield* cutBy('kill_group $p')
          assert.match(same.said, /ended [1-9]/u)
          assert.deepStrictEqual(yield* again, [], 'a cut run stores no red: the earlier passes still count')

          yield* repo.write('src/value.ts', 'export const value = 2\n')
          assert.deepStrictEqual(yield* again, both)
          const edited = yield* cutBy('kill_group $p')
          assert.match(edited.said, /ended [1-9]/u)
          assert.deepStrictEqual(yield* again, both, 'nor a pass, also of the file that had ended')

          yield* fs.writeFileString(go, '')
          assert.strictEqual((yield* whole).code, 0)
          assert.deepStrictEqual(yield* again, [], 'and the next run that ends stores both')

          // What the order of the kill prevents: with its child gone first, the same test ends red and its pass is over.
          yield* fs.remove(go)
          const alone = yield* cutBy('kill -TERM "$child"')
          assert.match(alone.said, /ended 1\n/u)
          assert.deepStrictEqual(yield* again, ['held.test.ts'])
        }),
      ).pipe(Effect.provide(layer)),
    // Five real Vitest runs in processes of their own, and `kill_group` waits a second in two of them.
    120_000,
  )

  it.effect(
    'are neither passes nor reds when Vitest stops the run itself',
    () =>
      Effect.scoped(
        Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem
          const path = yield* Path.Path
          const outside = yield* fs.realPath(yield* fs.makeTempDirectoryScoped({ prefix: 'notrecode-unit-cut-' }))
          const waitFor = `${isThere}import { Schedule } from 'effect'
const write = file => run(Effect.flatMap(FileSystem.FileSystem, fs => fs.writeFileString('${outside}/' + file, '')))
const appears = file => run(Effect.flatMap(FileSystem.FileSystem, fs => fs.access('${outside}/' + file)).pipe(Effect.retry(Schedule.spaced('20 millis')), Effect.provide(NodeServices.layer)))
`
          const repo = yield* fixture({
            'red.test.ts': `${imports}${waitFor}test('red unless calm', async () => {
  if (isThere('${outside}/calm')) return
  await appears('began')
  expect(1).toBe(2)
}, 20_000)
`,
            // Stopped by the other file's red in its second test, so its third never runs.
            'stopped.test.ts': `${imports}${waitFor}test('ends', () => expect(1).toBe(1))
test('is told to stop', async ({ signal }) => {
  if (isThere('${outside}/calm')) return
  const stopped = new Promise(resolve => signal.addEventListener('abort', resolve))
  await write('began')
  await stopped
}, 20_000)
test('is never reached', () => expect(1).toBe(1))
`,
            'vitest.config.ts': `import { defineConfig } from 'vitest/config'
const setupFiles = process.env.NOTRECODE_TRACE_READS === '1' ? ['./tooling/vitest/trace-reads.ts'] : []
export default defineConfig({
  cacheDir: 'node_modules/.vitest',
  test: { experimental: { recordDependencies: true }, projects: [{ test: { name: 'unit', pool: 'threads', maxWorkers: 2, setupFiles, include: ['*.test.ts'] } }] },
})
`,
          })
          const calm = path.join(outside, 'calm')
          yield* fs.writeFileString(calm, '')
          const whole = yield* runVitest({ context: repo.context, filters: [] })
          assert.deepStrictEqual([whole.failed, whole.stored], [[], 2], whole.notes.join(' | '))

          yield* fs.remove(calm)
          const stopped = yield* runVitest({ context: { ...repo.context, read: false }, filters: [], args: ['--bail=1'] })
          assert.deepStrictEqual([stopped.failed, stopped.stored, stopped.unhandled], [['red.test.ts'], 0, 1])
          assert.deepStrictEqual([...stopped.notes], ['the run was cut short: nothing from it was stored, neither pass nor red'])
          assert.deepStrictEqual(yield* missing(repo.context), [])
        }),
      ).pipe(Effect.provide(layer)),
    60_000,
  )

  it.effect(
    'name a red file on stderr while the rest of the batch still runs',
    () =>
      Effect.scoped(
        Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem
          const path = yield* Path.Path
          const spawner = yield* ChildProcessSpawner.ChildProcessSpawner
          const repo = yield* fixture({
            'red.test.ts': `import { expect, test } from 'vitest'\ntest('red', () => expect(1).toBe(2))\n`,
            // Green only once the line about the red file was read here, so a line printed after the batch turns it red too.
            'waits.test.ts': `import * as NodeServices from '@effect/platform-node/NodeServices'
import { Effect, FileSystem, Schedule } from 'effect'
import { test } from 'vitest'
test('ends after the red file was named', () =>
  Effect.runPromise(
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem
      yield* fs.access('ignored/named').pipe(Effect.retry(Schedule.spaced('20 millis')))
    }).pipe(Effect.provide(NodeServices.layer)),
  ), 20_000)
`,
            'vitest.config.ts': `import { defineConfig } from 'vitest/config'
const setupFiles = process.env.NOTRECODE_TRACE_READS === '1' ? ['./tooling/vitest/trace-reads.ts'] : []
export default defineConfig({
  cacheDir: 'node_modules/.vitest',
  test: { experimental: { recordDependencies: true }, projects: [{ test: { name: 'unit', pool: 'threads', maxWorkers: 2, setupFiles, include: ['*.test.ts'] } }] },
})
`,
            // A child, so its stderr can be read while it runs.
            'run.ts': `import * as NodeServices from '@effect/platform-node/NodeServices'
import { Console, Effect, Layer } from 'effect'
import { Digest, SecureRandom, Signature } from 'effect/crypto'
import { FetchHttpClient } from 'effect/http'
import { layerNode } from '${checkout}/packages/host/src/index.ts'
import { runVitest } from '${checkout}/tooling/cache/run-unit.ts'
const layer = Layer.mergeAll(NodeServices.layer, layerNode, FetchHttpClient.layer, Digest.layerWebCrypto, Signature.layerWebCrypto.pipe(Layer.provide(SecureRandom.layerWebCrypto)))
const context = { cwd: import.meta.dirname, stores: [], trust: 'any', trusted: { keys: [] }, signer: undefined, environment: {}, read: true }
const outcome = await Effect.runPromise(runVitest({ context, filters: [] }).pipe(Effect.provide(layer)))
await Effect.runPromise(Console.log('\\n' + JSON.stringify({ ran: outcome.ran, failed: outcome.failed })))
`,
          })
          const child = yield* spawner.spawn(ChildProcess.make('node', ['run.ts'], { cwd: repo.root, stdin: 'ignore' }))
          const [named, stdout] = yield* Effect.all(
            [
              Stream.decodeText(child.stderr).pipe(
                Stream.splitLines,
                Stream.filter(line => line.startsWith('{"failing"')),
                Stream.tap(() =>
                  fs
                    .makeDirectory(path.join(repo.root, 'ignored'), { recursive: true })
                    .pipe(Effect.andThen(fs.writeFileString(path.join(repo.root, 'ignored/named'), ''))),
                ),
                Stream.runCollect,
              ),
              Stream.mkString(Stream.decodeText(child.stdout)),
            ],
            { concurrency: 'unbounded' },
          )
          assert.deepStrictEqual([...named], ['{"failing":"red.test.ts"}'])
          assert.deepStrictEqual(JSON.parse(stdout.trim().split('\n').at(-1) ?? ''), { ran: 2, failed: ['red.test.ts'] })
        }),
      ).pipe(Effect.provide(layer)),
    60_000,
  )
})
