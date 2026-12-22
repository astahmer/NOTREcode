import { assert, describe, it } from '@effect/vitest'
import { runsList } from '@notrecode/runs/contracts'
import { SqlitePlatform } from '@notrecode/storage-sqlite'
import { Effect, Tracer } from 'effect'
import { ChildProcess, ChildProcessSpawner } from 'effect/process'
import { SqlClient } from 'effect/sql'
import { integrationsList, landingQueue } from '../src/contracts.ts'
import { boot, database, platform, recordingTracer } from './harness.ts'

/**
 * The queue ships on by default, so an installation that has never queued anything and has configured no fleet loads it
 * on every start. What that boot may cost is one migration, once, and one pass over an empty store: the pump is the only
 * recurring work the plugin has (`drainLoop` renews a claim and loops while a target has entries), it is forked per
 * target that has queued work, and nothing else here holds a timer, polls or spawns: the fleet ledger's watch and
 * settle interval start only when `integration-queue.fleet` names its files, and unset means the fleet reads are refused
 * at the point of a call, never read at boot.
 */

/** The three tables the plugin's setup migrates, and how many rows each holds on this database file. */
const tableCounts = (filename: string) =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient
    const [entries = []] = [yield* sql`SELECT count(*) AS rows FROM integration_entries`]
    const [batches = []] = [yield* sql`SELECT count(*) AS rows FROM integration_batches`]
    const [lines = []] = [yield* sql`SELECT count(*) AS rows FROM integration_fleet_lines`]

    return { entries: Number(entries[0]?.rows ?? 0), batches: Number(batches[0]?.rows ?? 0), lines: Number(lines[0]?.rows ?? 0) }
  }).pipe(Effect.provide(SqlitePlatform.node({ filename })))

describe('an idle queue', () => {
  it.live(
    'does no recurring work and spawns nothing: no pump, no run, no claim, and the fleet reads stay uncalled',
    () =>
      Effect.gen(function* () {
        const filename = yield* database
        const real = yield* ChildProcessSpawner.ChildProcessSpawner
        /** Every command the boot tried to spawn: an idle queue spawns none, not even the host lock's `flock`. */
        const spawned: Array<string> = []
        const counted = ChildProcessSpawner.make(command => {
          spawned.push(command._tag)
          return real.spawn(command)
        })
        const { spans, tracer } = recordingTracer()
        const kernel = yield* boot({ filename }).pipe(
          Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, counted),
          Effect.provideService(Tracer.Tracer, tracer),
        )

        // The boot resumes the queue in a forked fiber: give it its turns, so a pump it started would be visible.
        yield* Effect.forEach(Array.from({ length: 32 }), () => Effect.yieldNow, { discard: true })

        assert.deepStrictEqual(spawned, [], 'an idle queue starts no child process')
        // The counter is live: a spawn asked of the same service is one it records, so the empty list above is a
        // measurement and not a wrapper nothing calls.
        yield* Effect.scoped(counted.spawn(ChildProcess.make('/bin/sh', ['-c', 'true']))).pipe(Effect.asVoid)
        assert.strictEqual(spawned.length, 1, 'the counting spawner records a spawn it is asked for')
        assert.deepStrictEqual(
          spans.filter(name => name.startsWith('integration queue ')),
          [],
          `an idle queue runs no stack, gate, land or drain; saw ${JSON.stringify(spans)}`,
        )
        assert.deepStrictEqual(yield* kernel.invoke(integrationsList, { limit: 100 }), [], 'nothing is queued')
        assert.deepStrictEqual(yield* kernel.invoke(runsList, {}), [], 'no landing run was started')
        // The setup migrated its three tables, and left them empty: a boot claims nothing.
        assert.deepStrictEqual(
          yield* tableCounts(filename),
          { entries: 0, batches: 0, lines: 0 },
          'the migration created the tables, and the boot wrote no row',
        )
        // With no fleet configured the fleet reads are refused when asked, which is what keeps a boot from reading: the
        // refusal names the setting to point them at.
        const queue = yield* Effect.flip(kernel.invoke(landingQueue, {}))
        assert.strictEqual(queue._tag, 'LandingQueueUnavailable')
        if (queue._tag === 'LandingQueueUnavailable') {
          assert.include(queue.message, 'the fleet landing queue is not configured')
          assert.include(queue.hint, 'integration-queue.fleet')
        }
      }).pipe(Effect.provide(platform)),
    30_000,
  )
})
