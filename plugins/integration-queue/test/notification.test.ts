import { makeKernelWithBus } from '@notrecode/events-bus/testing'
import * as NodeServices from '@effect/platform-node/NodeServices'
import { assert, describe, it } from '@effect/vitest'
import { makeInboxPlugin } from '@notrecode/inbox'
import { inboxList } from '@notrecode/inbox/contracts'
import { type Invocation, withInvocation } from '@notrecode/kernel/invocation'
import { Kernel, type KernelShape } from '@notrecode/kernel/kernel-service'
import { notificationRoutingPlugin } from '@notrecode/notification-routing'
import { notificationsMute, notificationsSetQuietHours, notificationsUnmute } from '@notrecode/notification-routing/contracts'
import { notifyRoute, type RouteOutcome, type RouteRequest } from '@notrecode/runtime-contracts/notifications'
import { runsPlugin } from '@notrecode/runs'
import { SqlitePlatform } from '@notrecode/storage/platform-sqlite'
import { threadsPlugin } from '@notrecode/threads'
import { threadsCreate } from '@notrecode/threads/contracts'
import { Effect, FileSystem, Path } from 'effect'
import {
  type ParkedIntegration,
  parkedStatuses,
  publishParkedIntegration,
  queueNotificationKinds,
  queueParkedDedupeKey,
  queueParkedKind,
} from '../src/notification.ts'

/** The person who asked for the landing: the only one a parked entry reaches. */
const alice: Invocation = { participant: { id: 'alice', kind: 'human' }, scope: {}, correlationId: 'corr-alice' }

/** A fresh SQLite file per test: rows and preferences are stored, and no test may see another's. */
const temporary = <A, E>(body: (kernel: KernelShape) => Effect.Effect<A, E>) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem
    const path = yield* Path.Path
    const filename = path.join(yield* fs.makeTempDirectoryScoped(), 'integration-queue.db')
    return yield* Effect.gen(function* () {
      const kernel = yield* makeKernelWithBus([
        threadsPlugin,
        runsPlugin(),
        makeInboxPlugin({ notificationKinds: [...queueNotificationKinds] }),
        notificationRoutingPlugin({ channels: ['in-app', 'desktop'] }),
      ])
      return yield* body(kernel)
    }).pipe(Effect.provide(SqlitePlatform.node({ filename })))
  }).pipe(Effect.scoped, Effect.provide(NodeServices.layer))

const rowsFor = (kernel: KernelShape, who: Invocation) => kernel.invoke(inboxList, { status: 'all' }).pipe(withInvocation(who))

/** A thread alice asked for, and the parking of the entry that worked it. */
const parkedIn = (kernel: KernelShape) =>
  Effect.gen(function* () {
    const thread = yield* kernel.invoke(threadsCreate, { title: 'Fix login' }).pipe(withInvocation(alice))

    const parked: ParkedIntegration = {
      participant: alice.participant,
      title: 'Integration 1a2b3c4d conflicted',
      body: 'Integration 1a2b3c4d onto main not landed: the rebase left conflicts in kkmnoprs. Resolve them in the thread workspace, then `notre integrations enqueue thread-1`.',
      thread: thread.id,
      entry: 'entry-1',
      status: 'conflicted',
    }
    return parked
  })

const route = (severity: 'failed' | 'info'): RouteRequest => ({
  audience: { _tag: 'Participant', participant: alice.participant.id },
  kind: queueParkedKind.id,
  severity,
  subject: { kind: 'integration', id: 'entry-1' },
  channels: ['in-app', 'desktop'],
})

const channels = (outcome: RouteOutcome) => {
  assert.strictEqual(outcome._tag, 'Routed')
  if (outcome._tag !== 'Routed') throw new Error('the router refused')
  return outcome.recipients[0]?.channels
}

describe('queue.parked notification', () => {
  it.effect('a parked entry reaches the person who asked as one neutral row, keyed by the entry', () =>
    temporary(kernel =>
      Effect.gen(function* () {
        const parked = yield* parkedIn(kernel)
        yield* publishParkedIntegration(parked).pipe(Effect.provideService(Kernel, kernel))
        const rows = (yield* rowsFor(kernel, alice)).items
        assert.lengthOf(rows, 1)
        const [row] = rows
        if (row === undefined) return yield* Effect.die('no row')
        assert.strictEqual(row.title, parked.title)
        assert.include(row.body, 'notre integrations enqueue', 'the recovery command, never a failing check’s output')
        const notice = row.notification
        if (notice === null) return yield* Effect.die('a center row carries its notice')
        assert.strictEqual(notice.kind, queueParkedKind.id)
        assert.strictEqual(notice.severity, 'failed')
        assert.strictEqual(notice.eventId, queueParkedDedupeKey(parked.entry))
        assert.deepStrictEqual(notice.subject, { kind: 'integration', id: parked.entry, thread: parked.thread })
        // Settling an entry is once: the same entry published again is the same news, not a second row.
        yield* publishParkedIntegration(parked).pipe(Effect.provideService(Kernel, kernel))
        assert.lengthOf((yield* rowsFor(kernel, alice)).items, 1)
        // A landed or cancelled entry is not a park: only the three parked statuses ask for a person.
        assert.deepStrictEqual([...parkedStatuses], ['conflicted', 'refused', 'failed'])
      }),
    ),
  )

  it.effect('the requester’s routing still applies: a mute and quiet hours silence the interruption, never the record', () =>
    temporary(kernel =>
      Effect.gen(function* () {
        const parked = yield* parkedIn(kernel)
        yield* publishParkedIntegration(parked).pipe(Effect.provideService(Kernel, kernel))
        yield* kernel.invoke(notificationsMute, { kind: queueParkedKind.id }).pipe(withInvocation(alice))
        assert.deepStrictEqual(channels(yield* kernel.invoke(notifyRoute, route('failed')).pipe(withInvocation(alice))), [
          // The in-app record is not an interruption, so a mute never silences it.
          { channel: 'in-app', decision: 'deliver', reason: 'default' },
          { channel: 'desktop', decision: 'suppress', reason: 'mute' },
        ])
        yield* kernel.invoke(notificationsUnmute, { kind: queueParkedKind.id }).pipe(withInvocation(alice))
        yield* kernel
          .invoke(notificationsSetQuietHours, {
            quiet: { zone: 'Europe/Paris', days: ['monday', 'tuesday', 'wednesday', 'thursday', 'friday', 'saturday', 'sunday'], start: '00:00', end: '23:59' },
          })
          .pipe(withInvocation(alice))
        // `failed` is not a blocking breakthrough: the record holds and the popup waits for the window to close.
        assert.deepStrictEqual(channels(yield* kernel.invoke(notifyRoute, route('failed')).pipe(withInvocation(alice))), [
          { channel: 'in-app', decision: 'deliver', reason: 'default' },
          { channel: 'desktop', decision: 'suppress', reason: 'quiet-hours' },
        ])
        assert.lengthOf((yield* rowsFor(kernel, alice)).items, 1, 'routing decides channels, never the record')
      }),
    ),
  )
})
