import * as NodeServices from '@effect/platform-node/NodeServices'
import { assert, describe, it } from '@effect/vitest'
import { Host } from '@notrecode/host'
import { Effect, FileSystem, Path, Schema } from 'effect'
import { ChildProcess, ChildProcessSpawner } from 'effect/process'
import { GateCache } from '../cache.ts'

/**
 * A check that reads as the generators do: a module it imports, a manifest behind a `node_modules` link, a folder it
 * lists, a path it asks for, and a child it starts with an environment of its own, which reads one more file.
 */
const check = `
import { spawn } from 'node:child_process'
import { existsSync, readFileSync, readdirSync } from 'node:fs'
import './imported.mjs'
readFileSync('node_modules/linked/data.json')
readdirSync('plugins')
existsSync('docs/linked.md')
spawn(process.execPath, ['child.mjs'], { env: {}, stdio: 'inherit' }).on('exit', code => process.exit(code))
`

const files = {
  'package.json': '{}',
  'check.mjs': check,
  'child.mjs': "import { readFile } from 'node:fs/promises'\nawait readFile('child.json')\n",
  'imported.mjs': 'export {}\n',
  'child.json': '{}',
  'packages/linked/data.json': '{}',
  'plugins/a/package.json': '{}',
  'docs/linked.md': 'x',
  'tooling/unrelated.ts': 'x',
}

/**
 * The scratch tree, and one run of its check through `runRecorded`: whether it was skipped. `stale` asks the same without
 * starting the check: whether it would run now. It answers red, so it records nothing.
 */
const gate = (overrides: Record<string, string> = {}) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem
    const path = yield* Path.Path
    const host = yield* Host
    const spawner = yield* ChildProcessSpawner.ChildProcessSpawner
    const root = yield* fs.realPath(yield* fs.makeTempDirectoryScoped({ prefix: 'notrecode-recorded-' }))
    const old = new Date(1_700_000_000_000)
    const write = Effect.fn('write')(function* (file: string, text: string) {
      yield* fs.makeDirectory(path.dirname(path.join(root, file)), { recursive: true })
      yield* fs.writeFileString(path.join(root, file), text)
      yield* fs.utimes(path.join(root, file), old, old)
    })
    yield* Effect.forEach(Object.entries({ ...files, ...overrides }), ([file, text]) => write(file, text), { discard: true })
    yield* fs.makeDirectory(path.join(root, 'node_modules'))
    yield* fs.symlink(path.join(root, 'packages/linked'), path.join(root, 'node_modules/linked'))
    const always = ['package.json', 'plugins/*/package.json']
    const scope = { root, globs: ['tooling/*.ts', '*.mjs'], noCache: false }
    const passes = (env: Readonly<Record<string, string>>) =>
      Effect.scoped(
        Effect.flatMap(
          spawner.spawn(
            ChildProcess.make(host.execPath, ['check.mjs'], { cwd: root, stdin: 'ignore', stdout: 'ignore', stderr: 'ignore', env, extendEnv: true }),
          ),
          handle => Effect.map(handle.exitCode, code => code === 0),
        ),
      )
    const run = Effect.map(GateCache.runRecorded({ scope: { ...scope, gate: 'probe' }, always, run: passes }), result => result.cached)
    const stale = Effect.map(GateCache.runRecorded({ scope: { ...scope, gate: 'probe' }, always, run: () => Effect.succeed(false) }), result => !result.cached)
    let computed = 0
    const value = GateCache.value({
      scope: { ...scope, gate: 'probe value' },
      always,
      schema: Schema.Number,
      compute: env => Effect.map(passes(env), () => (computed += 1)),
    })

    return { run, stale, value, write, remove: (file: string) => fs.remove(path.join(root, file), { recursive: true }) }
  })

describe('a key of recorded reads', () => {
  it.live('skips an unchanged check, also after an edit of a file nothing read', () =>
    Effect.gen(function* () {
      const { run, write } = yield* gate()
      assert.isFalse(yield* run)
      assert.isTrue(yield* run)
      yield* write('tooling/unrelated.ts', 'changed')
      assert.isTrue(yield* run, 'a declared glob matches it, but the check never opened it')
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  )

  const changes = [
    ['an imported module', 'imported.mjs', 'export const changed = 1\n'],
    ['a file read through a workspace link', 'packages/linked/data.json', '{"changed":true}'],
    ['a file only its child read', 'child.json', '{"changed":true}'],
    ['a manifest that was not there', 'package.json', '{"type":"module"}'],
    ['a new folder beside the listed ones', 'plugins/b/readme.md', 'new'],
    ['a new package manifest', 'plugins/a/package.json', '{"name":"a"}'],
  ] as const
  it.live('reruns on each change of what it read, listed or asked for, and is known again once that is undone', () =>
    Effect.gen(function* () {
      const { run, stale, write, remove } = yield* gate()
      assert.isFalse(yield* run)
      for (const [what, file, text] of changes) {
        yield* write(file, text)
        assert.isTrue(yield* stale, `reruns on ${what}`)
        const before = Object.entries(files).find(([name]) => name === file)?.[1]
        yield* before === undefined ? remove('plugins/b') : write(file, before)
        assert.isFalse(yield* stale, `${what}, undone`)
      }
      yield* remove('docs/linked.md')
      assert.isTrue(yield* stale, 'reruns when a file it only asked for is deleted')
      // The second record is made over the first, with every change in the tree.
      for (const [, file, text] of changes) yield* write(file, text)
      assert.isFalse(yield* run)
      assert.isTrue(yield* run)
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  )

  it.live('keeps a computed value until a file its process read changes', () =>
    Effect.gen(function* () {
      const { value, write } = yield* gate()
      assert.strictEqual(yield* value, 1)
      yield* write('tooling/unrelated.ts', 'changed')
      assert.strictEqual(yield* value, 1, 'a declared glob matches it, but the process never opened it')
      yield* write('child.json', '{"changed":true}')
      assert.strictEqual(yield* value, 2)
      yield* write('plugins/a/package.json', '{"name":"a"}')
      assert.strictEqual(yield* value, 3, 'a manifest always counts')
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  )

  it.live('never records a red run', () =>
    Effect.gen(function* () {
      const { run, stale } = yield* gate({ 'child.mjs': 'process.exit(1)\n' })
      assert.isFalse(yield* run)
      assert.isTrue(yield* stale)
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  )

  it.live('keeps the declared globs when a process it started was not watched', () =>
    Effect.gen(function* () {
      const { run, stale, write } = yield* gate({ 'child.mjs': "import { execFileSync } from 'node:child_process'\nexecFileSync('true')\n" })
      assert.isFalse(yield* run)
      assert.isTrue(yield* run)
      yield* write('tooling/unrelated.ts', 'changed')
      assert.isTrue(yield* stale, 'nobody knows what the other program read')
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  )
})
