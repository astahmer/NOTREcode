import * as NodeServices from '@effect/platform-node/NodeServices'
import { assert, describe, it } from '@effect/vitest'
import { Effect, Schema } from 'effect'
import { runCliIn } from '@notrecode/cli-testing'
import { scratch } from '@notrecode/cli-testing/scratch'

const Listing = Schema.fromJsonString(
  Schema.Struct({
    generation: Schema.Number,
    operations: Schema.Array(
      Schema.Struct({
        id: Schema.String,
        kind: Schema.String,
        description: Schema.String,
        implementedBy: Schema.NullOr(Schema.String),
        contributions: Schema.Int,
        direct: Schema.Boolean,
        unresolved: Schema.NullOr(Schema.String),
      }),
    ),
  }),
)

describe('notre operations list: the live registry of this generation', () => {
  it.live(
    'lists every operation sorted, filters by id prefix, and a winner the text output names',
    () =>
      Effect.gen(function* () {
        const dirs = yield* scratch
        const notre = (...args: ReadonlyArray<string>) => runCliIn({ home: dirs.home, project: dirs.project, args })

        const all = yield* notre('operations', 'list', '--json')
        assert.isTrue(all.success, all.output)
        const listed = Schema.decodeUnknownSync(Listing)(all.stdout)
        assert.isAbove(listed.operations.length, 0)
        const ids = listed.operations.map(row => row.id)
        assert.deepStrictEqual(
          ids,
          [...ids].sort((left, right) => left.localeCompare(right)),
          'the live registry comes sorted',
        )

        const threads = yield* notre('operations', 'list', '--prefix', 'threads.', '--json')
        assert.isTrue(threads.success, threads.output)
        const filtered = Schema.decodeUnknownSync(Listing)(threads.stdout)
        assert.isAbove(filtered.operations.length, 0)
        assert.isTrue(filtered.operations.every(row => row.id.startsWith('threads.')))
        assert.strictEqual(filtered.generation, listed.generation)

        const text = yield* notre('operations', 'list', '--prefix', 'operations.')
        assert.isTrue(text.success, text.output)
        assert.include(text.stdout, 'generation ')
        assert.include(text.stdout, 'runtime/', 'the text output names the winning contribution')
        assert.include(text.stdout, 'operations.list')
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
    // Three in-process boots of the full CLI profile, each reading the live registry.
    60_000,
  )
})
