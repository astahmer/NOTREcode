import * as NodeServices from '@effect/platform-node/NodeServices'
import { assert, describe, it } from '@effect/vitest'
import { Codec } from '@notrecode/replay'
import { Effect, FileSystem, Path } from 'effect'
import { threadErrorArchive, threadTurnArchive } from './replay-fixtures.ts'

/**
 * The recordings under `fixtures/replay/` are checked in, so the tests read real archive bytes instead of an object this
 * repository built in memory. This case is the drift guard: a fixture someone hand-edited, or a generator that changed
 * without a re-run, fails here instead of quietly making a player test pass against something no session would write.
 */

const served = (name: string) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem
    const path = yield* Path.Path
    const source = yield* fs.readFileString(path.join(import.meta.dirname, 'fixtures', 'replay', name))
    // A fixture must be a whole v1 archive: manifest, contiguous records, footer -- the strict reader is the check.
    const lines = yield* Codec.decodeArchive(source)

    return { source, lines }
  })

describe('the checked-in replay recordings', () => {
  it.effect('each fixture is byte for byte the session its generator describes', () =>
    Effect.gen(function* () {
      const turn = yield* served('thread-turn.notrereplay')
      assert.strictEqual(turn.source, yield* threadTurnArchive)
      const error = yield* served('thread-error.notrereplay')
      assert.strictEqual(error.source, yield* threadErrorArchive)
    }).pipe(Effect.provide(NodeServices.layer)),
  )

  it.effect('both are whole v1 archives a reader accepts', () =>
    Effect.gen(function* () {
      for (const name of ['thread-turn.notrereplay', 'thread-error.notrereplay']) {
        const { lines } = yield* served(name)
        const footer = lines.at(-1)
        assert.strictEqual(footer?.kind, 'footer')
        assert.strictEqual(footer?.kind === 'footer' ? footer.status : '', 'complete', `${name} says what it holds`)
        assert.strictEqual(lines[0]?.kind, 'manifest')
      }
    }).pipe(Effect.provide(NodeServices.layer)),
  )
})
