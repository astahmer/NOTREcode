import * as NodeServices from '@effect/platform-node/NodeServices'
import { assert, describe, it } from '@effect/vitest'
import { Effect, FileSystem, Path } from 'effect'
import { pathToFileURL } from 'node:url'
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
    return (yield* Effect.promise(() => import(pathToFileURL(shim).href))) as Record<string, unknown>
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
