import * as NodeServices from '@effect/platform-node/NodeServices'
import { assert, describe, it } from '@effect/vitest'
import { Effect, FileSystem, Path } from 'effect'
import type { LockEntry } from '../src/contracts.ts'
import { Store } from '../src/store.ts'

/**
 * M65: an installed trusted package declares notification kinds the way a dropped-in plugin file does, beside its plugin.
 * The host reads the shim it loads, not the package entry, so the shim has to hand that export through; an entry without
 * it still loads, declaring nothing.
 */

const entry: LockEntry = {
  source: { _tag: 'Local', path: '/somewhere/doorbell' },
  resolved: { version: '1.0.0' },
  integrity: 'sha256-0123456789abcdef0123',
  version: '1.0.0',
  entry: 'index.mjs',
}

/** The exports of a generated shim these tests read: the host takes each as it comes, so none has a shape to check here. */
type ShimModule = {
  readonly default?: unknown
  readonly notificationKinds?: unknown
  readonly isolated?: unknown
  readonly polyglot?: unknown
}

const installed = (text: string) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem
    const path = yield* Path.Path
    const directory = yield* fs.makeTempDirectoryScoped({ prefix: 'notre-shim-' })
    const content = path.join(directory, Store.contentDirectory(entry.integrity))
    yield* fs.makeDirectory(content, { recursive: true })
    yield* fs.writeFileString(path.join(content, entry.entry), text)
    const shim = path.join(directory, 'doorbell.plugin.mjs')
    yield* fs.writeFileString(shim, Store.shimText({ id: 'doorbell', entry, source: '/somewhere/doorbell' }))

    const url = (yield* path.toFileUrl(shim)).href
    const module: ShimModule = yield* Effect.promise(() => import(/* @vite-ignore */ url))

    return module
  })

describe('the shim of an installed trusted package', () => {
  it.effect('hands the notification kinds its entry declares to the host', () =>
    Effect.gen(function* () {
      const module = yield* installed(`export default { id: 'doorbell' }\nexport const notificationKinds = [{ kind: { id: 'doorbell.rang' } }]\n`)
      assert.deepStrictEqual(module['notificationKinds'], [{ kind: { id: 'doorbell.rang' } }])
      assert.deepStrictEqual(module['default'], { id: 'doorbell' })
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  )

  it.effect('declares nothing for an entry that declares nothing', () =>
    Effect.gen(function* () {
      const module = yield* installed(`export default { id: 'doorbell' }\n`)
      assert.isUndefined(module['notificationKinds'])
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  )
})

/**
 * M69 (D165): a plugin whose code never runs in the server's process (an untrusted install runs isolated, a plugin in
 * another language runs in the language host) declares its notification kinds in its manifest, as data: `notifications:
 * [{ id, title, severity }]`. The manager records them in the lock entry and writes them into the shim it generates, the
 * file the host reads, so they reach Notification rules and Focus like a built-in's, and go with the plugin.
 */
const kinds = [
  { id: 'chime.rang', title: 'The chime rang', severity: 'blocking' },
  { id: 'chime.battery', title: 'The chime battery is low', severity: 'info', version: 2 },
] as const

const declaring: LockEntry = {
  source: { _tag: 'Local', path: '/somewhere/chime' },
  resolved: { version: '1.0.0' },
  integrity: 'sha256-0123456789abcdef0123',
  version: '1.0.0',
  entry: 'index.mjs',
  notifications: kinds,
}

const isolation = { read: [], write: [], childProcess: false, net: false, secrets: [], operations: [] }

const importedWith = (text: string, files: Readonly<Record<string, string>> = {}) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem
    const path = yield* Path.Path
    const directory = yield* fs.makeTempDirectoryScoped({ prefix: 'notre-shim-' })
    for (const [name, content] of Object.entries(files)) {
      const file = path.join(directory, Store.contentDirectory(declaring.integrity), name)
      yield* fs.makeDirectory(path.dirname(file), { recursive: true })
      yield* fs.writeFileString(file, content)
    }
    const shim = path.join(directory, 'chime.plugin.mjs')
    yield* fs.writeFileString(shim, text)

    const url = (yield* path.toFileUrl(shim)).href
    const module: ShimModule = yield* Effect.promise(() => import(/* @vite-ignore */ url))

    return module
  })

describe('the shim of a plugin whose manifest declares notification kinds', () => {
  it.effect('hands them to the host when the plugin runs isolated', () =>
    Effect.gen(function* () {
      const module = yield* importedWith(Store.shimText({ id: 'chime', entry: declaring, source: '/somewhere/chime', isolation }))
      assert.isDefined(module['isolated'])
      assert.deepStrictEqual(module['notificationKinds'], kinds)
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  )

  it.effect('hands them to the host when the plugin is written in another language', () =>
    Effect.gen(function* () {
      const module = yield* importedWith(Store.shimText({ id: 'chime', entry: { ...declaring, kind: 'lua', entry: 'plugin.lua' }, source: '/somewhere/chime' }))
      assert.isDefined(module['polyglot'])
      assert.deepStrictEqual(module['notificationKinds'], kinds)
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  )

  it.effect('hands them to the host for a trusted entry that exports none of its own, and prefers the entry’s', () =>
    Effect.gen(function* () {
      const plain = yield* importedWith(Store.shimText({ id: 'chime', entry: declaring, source: '/somewhere/chime' }), {
        'index.mjs': `export default { id: 'chime' }\n`,
      })
      assert.deepStrictEqual(plain['notificationKinds'], kinds)
      const own = yield* importedWith(Store.shimText({ id: 'chime', entry: declaring, source: '/somewhere/chime' }), {
        'index.mjs': `export default { id: 'chime' }\nexport const notificationKinds = ['its own']\n`,
      })
      assert.deepStrictEqual(own['notificationKinds'], ['its own'])
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  )

  it.effect('declares nothing when the manifest declares nothing', () =>
    Effect.gen(function* () {
      const { notifications: _, ...without } = declaring
      const module = yield* importedWith(Store.shimText({ id: 'chime', entry: without, source: '/somewhere/chime', isolation }))
      assert.isUndefined(module['notificationKinds'])
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  )
})
