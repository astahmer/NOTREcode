import * as NodeServices from '@effect/platform-node/NodeServices'
import { assert, describe, it } from '@effect/vitest'
import { withInvocation } from '@notrecode/kernel/invocation'
import { makeKernel } from '@notrecode/kernel/kernel'
import { type KernelShape } from '@notrecode/kernel/kernel-service'
import { human } from '@notrecode/kernel-test/invocation'
import { runsPlugin } from '@notrecode/runs'
import { SqlitePlatform } from '@notrecode/storage-sqlite'
import { Effect, FileSystem, Path } from 'effect'
import { type LandingFleet, landingClaim, landingPushTurn, landingRenew, landingSettle } from '../src/contracts.ts'
import { integrationQueuePlugin } from '../src/index.ts'
import { LedgerFormat } from '../src/landing-ledger.ts'

/**
 * `landing.claim` / `renew` / `pushTurn` / `settle` (plans/work/shared-landing-store.md S4): the shared store over the
 * configured ledger, only when the fleet setting `leases` opts in. Every case runs on a ledger in a temp folder.
 */

const worker = human('worker', { correlationId: 'test' })

const withLeases = <A, E>(
  body: (context: {
    readonly kernel: KernelShape
    readonly ledger: Effect.Effect<ReadonlyArray<string>, unknown, FileSystem.FileSystem>
  }) => Effect.Effect<A, E, FileSystem.FileSystem | Path.Path>,
  options: { readonly leases: LandingFleet['leases'] },
) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem
    const path = yield* Path.Path
    const directory = yield* fs.makeTempDirectoryScoped({ prefix: 'notrecode-landing-leases-' })
    const fleet = { queue: path.join(directory, 'land-queue.txt'), ledger: path.join(directory, 'ledger.tsv') }
    yield* fs.writeFileString(fleet.queue, '')
    yield* fs.writeFileString(fleet.ledger, ['1\t2026-12-20 10:00:00\ta\tqueued\tby=me', '2\t2026-12-20 10:00:01\tb\tqueued\tby=me', ''].join('\n'))
    const kernel = yield* makeKernel([
      runsPlugin(),
      integrationQueuePlugin({
        paused: true,
        fleet: options.leases === undefined ? fleet : { queue: fleet.queue, ledger: fleet.ledger, leases: options.leases },
      }),
    ]).pipe(Effect.provide(SqlitePlatform.node({ filename: path.join(directory, 'integrations.db') })))
    const ledger = Effect.map(fs.readFileString(fleet.ledger), text =>
      LedgerFormat.rows(text).map(row => `${row.seq} ${row.branch} ${row.state} ${row.detail}`),
    )

    return yield* body({ kernel, ledger })
  }).pipe(Effect.scoped, Effect.provide(NodeServices.layer))

describe('landing leases', () => {
  it.live('claim, push turn and settle land a line through the configured ledger', () =>
    withLeases(
      ({ kernel, ledger }) =>
        Effect.gen(function* () {
          const claimed = yield* kernel.invoke(landingClaim, { host: 'm1', max: 1, leaseMillis: 60_000 }).pipe(withInvocation(worker))
          assert.deepStrictEqual(claimed._tag === 'Claimed' ? [claimed.lease, claimed.lines.map(line => line.branch)] : claimed, ['L1', ['a']])
          const renewed = yield* kernel.invoke(landingRenew, { lease: 'L1', host: 'm1', leaseMillis: 60_000 }).pipe(withInvocation(worker))
          assert.strictEqual(renewed._tag, 'Renewed')
          assert.deepStrictEqual(yield* kernel.invoke(landingPushTurn, { lease: 'L1', host: 'm1' }).pipe(withInvocation(worker)), { _tag: 'Granted', fence: 1 })
          const settled = yield* kernel
            .invoke(landingSettle, { lease: 'L1', host: 'm1', verdict: 'pushed', detail: 'pushed 0123456789ab', fence: 1 })
            .pipe(withInvocation(worker))
          assert.deepStrictEqual(settled, { _tag: 'Settled' })
          assert.deepStrictEqual((yield* ledger).slice(2), ['1 a running batch of 1 on m1 (lease L1)', '1 a pushed pushed 0123456789ab'])
        }),
      { leases: 'local' },
    ),
  )

  it.live('refuses every lease op while the fleet setting leaves leases off, and writes nothing', () =>
    withLeases(
      ({ kernel, ledger }) =>
        Effect.gen(function* () {
          const refused = yield* Effect.flip(kernel.invoke(landingClaim, { host: 'm1', max: 1, leaseMillis: 60_000 }).pipe(withInvocation(worker)))
          assert.include(refused._tag === 'LandingQueueUnavailable' ? refused.hint : refused._tag, '`leases: "local"`')
          assert.strictEqual((yield* ledger).length, 2)
        }),
      { leases: undefined },
    ),
  )
  it.live('a shared store setting resolves its token by reference and refuses without a Secrets service', () =>
    withLeases(
      ({ kernel, ledger }) =>
        Effect.gen(function* () {
          const refused = yield* Effect.flip(kernel.invoke(landingClaim, { host: 'm1', max: 1, leaseMillis: 60_000 }).pipe(withInvocation(worker)))
          assert.include(refused._tag === 'LandingQueueUnavailable' ? refused.message : refused._tag, 'secret:LANDING_STORE_TOKEN')
          assert.strictEqual((yield* ledger).length, 2)
        }),
      { leases: { url: 'https://landing-store.example/queues/notrecode', token: 'secret:LANDING_STORE_TOKEN' } },
    ),
  )
})
