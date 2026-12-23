import * as NodeServices from '@effect/platform-node/NodeServices'
import { assert, describe, it } from '@effect/vitest'
import { Effect, FileSystem, Path } from 'effect'
import { OwnEntry } from '../src/index.ts'

const asBuild = (build: string) =>
  Effect.acquireRelease(
    Effect.sync(() => {
      const before = globalThis.NOTRE_BUILD_ID
      globalThis.NOTRE_BUILD_ID = build
      return before
    }),
    before =>
      Effect.sync(() => {
        globalThis.NOTRE_BUILD_ID = before
      }),
  )

describe('the entry a running build re-enters', () => {
  it.effect('is its own build’s file beside the script, and the script itself when there is none', () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem
      const path = yield* Path.Path
      const dist = yield* fs.makeTempDirectoryScoped()
      const script = path.join(dist, 'notre.mjs')
      const own = path.join(dist, OwnEntry.fileName('build-a'))
      yield* fs.writeFileString(own, '')
      assert.strictEqual(yield* OwnEntry.of(script), script, 'a source run has no build')
      yield* asBuild('build-a')
      assert.strictEqual(yield* OwnEntry.of(script), own)
      assert.strictEqual(yield* OwnEntry.of('/$bunfs/root/notre'), '/$bunfs/root/notre', 'a compiled binary re-enters itself')
      assert.isUndefined(yield* OwnEntry.of(undefined))
      yield* fs.remove(own)
      assert.strictEqual(yield* OwnEntry.of(script), script, 'a bundle published without it')
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  )

  it('starts a child through the bundle’s script, through a binary itself, and not at all from a checkout', () => {
    const reenter = (script: string | undefined) => OwnEntry.reenter({ execPath: '/bin/node', script, args: ['worker', 'join'] })
    assert.deepStrictEqual(reenter('/dist/notre.mjs'), ['/bin/node', '/dist/notre.mjs', 'worker', 'join'])
    assert.deepStrictEqual(reenter('/$bunfs/root/notre'), ['/bin/node', 'worker', 'join'])
    assert.isUndefined(reenter('/repo/apps/cli/src/main.ts'))
    assert.isUndefined(reenter(undefined))
  })
})
