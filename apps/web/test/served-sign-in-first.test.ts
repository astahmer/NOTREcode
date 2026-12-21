import * as NodeServices from '@effect/platform-node/NodeServices'
import { assert, describe, it } from '@effect/vitest'
import { Effect, FileSystem, Path } from 'effect'

/**
 * A served page enters through sign-in before any plugin's detached page (`?gallery`, `?replay`, a pairing link) may
 * take it: a detached route that opened first would draw a plugin's page on a server nobody signed in to. `entry.ts`
 * runs its routes as a module side effect, so this reads its `start` and fails when the served branch stops leading.
 */
describe('served page boot order', () => {
  it.effect('a served page returns to sign-in before any detached route opens', () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem
      const path = yield* Path.Path
      const source = yield* fs.readFileString(path.join(import.meta.dirname, '../src/web/entry.ts'))
      const start = source.slice(source.indexOf('const start = async () => {'))
      const signIn = start.indexOf('if (served) return servedConnection()')
      const detached = start.indexOf('detachedRoutes')
      assert.isAtLeast(signIn, 0, '`start` no longer returns a served page to sign-in unconditionally')
      assert.isAtLeast(detached, 0, '`start` no longer opens detached routes')
      assert.isBelow(signIn, detached, 'a detached route opens before a served page reaches sign-in')
    }).pipe(Effect.provide(NodeServices.layer)),
  )
})
