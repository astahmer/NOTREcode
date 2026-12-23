import * as NodeServices from '@effect/platform-node/NodeServices'
import { assert, describe, it } from '@effect/vitest'
import { Effect, Schema } from 'effect'
import { runCliIn } from '@notrecode/cli-testing'
import { scratch } from '@notrecode/cli-testing/scratch'
import { expand } from './distributed-operations.ts'

const Listing = Schema.fromJsonString(
  Schema.Struct({
    operations: Schema.Array(
      Schema.Struct({
        id: Schema.String,
        implementedBy: Schema.NullOr(Schema.String),
        contributions: Schema.Int,
        unresolved: Schema.NullOr(Schema.String),
      }),
    ),
  }),
)

/**
 * What every exposure group names: the ids a `@default`, `@admin`, `@ui` or `@guest` token may call. A command the
 * help, the exposure table and the docs all list must answer, not fail with `MissingImpl` (QA remote #1: `notre web
 * servers`/`notre web open` were generated from the exposure and had no implementation to reach).
 */
const exposedIds = expand(['@default', '@admin', '@ui', '@guest'])

describe('every exposed operation has an implementation in the full profile', () => {
  it.live(
    'no exposed operation is MissingImpl: the operations listing names a winner for each',
    () =>
      Effect.gen(function* () {
        const dirs = yield* scratch
        const listed = yield* runCliIn({ home: dirs.home, project: dirs.project, args: ['operations', 'list', '--json'] })
        assert.isTrue(listed.success, listed.output)
        const rows = new Map(Schema.decodeUnknownSync(Listing)(listed.stdout).operations.map(row => [row.id, row] as const))
        // Only advertised operations are checked: an id an exposure group names but this profile never registers
        // (a capability's own read) is a registry question, not a missing contribution.
        const unimplemented = exposedIds.filter(id => rows.get(id)?.implementedBy === null)
        assert.deepStrictEqual(unimplemented, [], 'an exposed operation with no implementation cannot be run by any client: wire it in the plugin that owns it')
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
    // One in-process boot of the full CLI profile reading the live registry.
    60_000,
  )
})
