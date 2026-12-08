import * as NodeServices from '@effect/platform-node/NodeServices'
import { assert, describe, it } from '@effect/vitest'
import { withInvocation } from '@maocode/kernel'
import { Effect } from 'effect'
import { artifactsList, artifactsPut } from '../src/contracts.ts'
import { alice, artifactsKernel, pngBase64, scratch } from './harness.ts'

/**
 * The same bytes stored twice at once (two screenshots of one unchanged screen, two agents attaching one file) are one
 * artifact: the second writer finds the first one's row instead of failing on its id. Seen on 2026-12-07 as "the
 * artifact catalog could not be read or written: Failed to execute statement" for a message naming two identical PNGs.
 */
describe('identical bytes stored at once', () => {
  it.live('both puts answer the one artifact, pinned when either asked for it', () =>
    Effect.gen(function* () {
      const kernel = yield* artifactsKernel({ scratch: yield* scratch })
      const put = (pinned: boolean) => kernel.invoke(artifactsPut, { base64: pngBase64, name: 'shot.png', pinned }).pipe(withInvocation(alice))
      const stored = yield* Effect.all([put(false), put(true), put(false), put(false)], { concurrency: 'unbounded' })
      assert.strictEqual(new Set(stored.map(artifact => artifact.id)).size, 1)
      const listed = yield* kernel.invoke(artifactsList, {}).pipe(withInvocation(alice))
      assert.strictEqual(listed.artifacts.length, 1)
      assert.isTrue(listed.artifacts[0]?.pinned)
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  )
})
