import { assert, describe, it } from '@effect/vitest'
import { contribute } from '@notrecode/kernel/contribution'
import { CallerGrant, CallerOwner } from '@notrecode/kernel/invocation'
import { makeKernel } from '@notrecode/kernel/kernel'
import { definePlugin } from '@notrecode/kernel/plugin'
import { whenLoaded } from '@notrecode/kernel/when-loaded'
import { Effect, Ref } from 'effect'
import { type ActivityEntry, activityHostOnlyKinds, activityList, activityScan } from '../src/contracts.ts'
import { activityPlugin } from '../src/index.ts'

/**
 * `decision` and `trace` name other participants' operations and carry no participant of their own, so a caller that
 * reached the kernel through a server cannot prove an entry is its own: the fan-out withholds both kinds for a caller
 * with a `CallerGrant` and never scans them, while the person at the keyboard still reads them. The installation owner's
 * own session carries the grant too, but the server marks it `CallerOwner`: it is the person at their machine over a
 * transport, so it reads them as the host does.
 */

const entries = (kind: string): ReadonlyArray<ActivityEntry> => [
  { id: `${kind}:1`, kind, at: 1_000, level: 'warn', title: `${kind} entry`, detail: null, thread: null, project: null, inspect: null },
]

/** One owner per host-only kind, recording that its scan ran. */
const fixture = (scans: Ref.Ref<ReadonlyArray<string>>) =>
  definePlugin({
    id: 'host-only-fixture',
    version: '1.0.0',
    setup: Effect.sync(() =>
      [...activityHostOnlyKinds].map(kind =>
        whenLoaded(
          contribute(activityScan).impl({
            name: kind,
            match: { keys: [kind] },
            run: () => Ref.update(scans, previous => [...previous, kind]).pipe(Effect.as(entries(kind))),
          }),
        ),
      ),
    ),
  })

describe('activity host-only kinds', () => {
  it('names the kinds whose rows cannot be attributed to a caller', () => {
    assert.deepStrictEqual([...activityHostOnlyKinds], ['decision', 'trace'])
  })

  it.effect('withholds them from a restricted caller and never scans them, even when the reads are granted', () =>
    Effect.gen(function* () {
      const scans = yield* Ref.make<ReadonlyArray<string>>([])
      const kernel = yield* makeKernel([fixture(scans), activityPlugin({ kinds: [...activityHostOnlyKinds] })])
      const grant = new Set(['activity.list', 'decisions.recent', 'traces.list'])

      const listed = yield* kernel.invoke(activityList, {}).pipe(Effect.provideService(CallerGrant, grant))
      assert.deepStrictEqual(listed.entries, [])
      assert.deepStrictEqual(
        listed.kinds.map(kind => [kind.kind, kind.state, kind.count]),
        [
          ['decision', 'withheld', 0],
          ['trace', 'withheld', 0],
        ],
      )
      for (const kind of listed.kinds) assert.match(kind.message ?? '', /Ask an admin, or run `notre activity` on the NOTREcode server\./)
      assert.deepStrictEqual(yield* Ref.get(scans), [])
    }).pipe(Effect.scoped),
  )

  it.effect('lists them for the installation owner’s own session, which the server marks as the person at the machine', () =>
    Effect.gen(function* () {
      const scans = yield* Ref.make<ReadonlyArray<string>>([])
      const kernel = yield* makeKernel([fixture(scans), activityPlugin({ kinds: [...activityHostOnlyKinds] })])
      const grant = new Set(['activity.list', 'decisions.recent', 'traces.list'])

      const listed = yield* kernel.invoke(activityList, {}).pipe(Effect.provideService(CallerGrant, grant), Effect.provideService(CallerOwner, true))
      assert.deepStrictEqual(
        listed.kinds.map(kind => [kind.kind, kind.state, kind.count]),
        [
          ['decision', 'ok', 1],
          ['trace', 'ok', 1],
        ],
      )
      assert.deepStrictEqual((yield* Ref.get(scans)).toSorted(), ['decision', 'trace'])
    }).pipe(Effect.scoped),
  )

  it.effect('lists them for the person at the keyboard, who reached this kernel without a grant', () =>
    Effect.gen(function* () {
      const scans = yield* Ref.make<ReadonlyArray<string>>([])
      const kernel = yield* makeKernel([fixture(scans), activityPlugin({ kinds: [...activityHostOnlyKinds] })])
      const listed = yield* kernel.invoke(activityList, {})
      assert.deepStrictEqual(
        listed.kinds.map(kind => [kind.kind, kind.state, kind.count]),
        [
          ['decision', 'ok', 1],
          ['trace', 'ok', 1],
        ],
      )
      assert.deepStrictEqual((yield* Ref.get(scans)).toSorted(), ['decision', 'trace'])
    }).pipe(Effect.scoped),
  )
})
