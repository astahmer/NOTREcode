import { assert, describe, it } from '@effect/vitest'
import { contribute } from '@notrecode/kernel/contribution'
import { Kernel, type KernelShape } from '@notrecode/kernel/kernel-service'
import { definePlugin } from '@notrecode/kernel/plugin'
import { runsPlugin } from '@notrecode/runs'
import { type NotificationEvent, notifyPublish } from '@notrecode/runtime-contracts/notifications'
import { Effect, FileSystem, Option, Path, Ref, Stream } from 'effect'
import { integrationsWatch, isSettled } from '../../integration-queue/src/contracts.ts'
import { integrationQueuePlugin } from '../../integration-queue/src/index.ts'
import { workspacesAutoLand, workspacesCreate, workspacesLandReady, workspacesRevision, workspacesSnapshot } from '../src/contracts.ts'
import { publishAutoLanded } from '../src/notification.ts'
import { initRepo, services, workspaceKernel } from './harness.ts'

/**
 * Auto's inbox entry, on the queue path: a landing Auto queued tells the owner what moved and how to take it back when the
 * queue completes it, a landing a person asked for tells nobody, and a replay publishes under the entry's own key so the
 * inbox keeps one row.
 */

/** The notification sink: every publish is one event, kept as it came. */
const recordingNotifications = (seen: Ref.Ref<ReadonlyArray<NotificationEvent>>) =>
  definePlugin({
    id: 'recording-notifications',
    version: '1.0.0',
    operations: [notifyPublish],
    setup: Effect.succeed([
      contribute(notifyPublish).impl({
        name: 'recording',
        run: input => Ref.update(seen, events => [...events, input]).pipe(Effect.as({ _tag: 'Accepted' as const })),
      }),
    ]),
  })

/** The thread's settled landing, the way the landing board reads it: the queue's own subscription. */
const settledLanding = (kernel: KernelShape, thread: string) =>
  kernel.stream(integrationsWatch, { thread }).pipe(
    Stream.filter(entry => entry.thread === thread && isSettled(entry.status)),
    Stream.runHead,
    Effect.flatMap(Option.match({ onNone: () => Effect.die('no settled integration entry'), onSome: Effect.succeed })),
  )

/** A thread workspace with one file committed, and the commit a passed check run would have covered. */
const committed = (kernel: KernelShape, root: string, thread: string) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem
    const path = yield* Path.Path
    const workspace = yield* kernel.invoke(workspacesCreate, { thread, project: root })
    yield* fs.writeFileString(path.join(workspace.path, `${thread}.txt`), `${thread}\n`)
    yield* kernel.invoke(workspacesSnapshot, { thread, message: `feat: ${thread}` })
    const revision = yield* kernel.invoke(workspacesRevision, { thread })

    return revision.commitId
  })

describe('the inbox entry Auto leaves', () => {
  it.live(
    'a landing the queue completed posts one entry, under the entry id',
    () =>
      Effect.gen(function* () {
        const { root } = yield* initRepo
        const seen = yield* Ref.make<ReadonlyArray<NotificationEvent>>([])
        const kernel = yield* workspaceKernel({ plugins: [runsPlugin(), integrationQueuePlugin(), recordingNotifications(seen)] })
        const commit = yield* committed(kernel, root, 'auto')
        yield* kernel.invoke(workspacesAutoLand, { project: root, enabled: true })

        const queued = yield* kernel.invoke(workspacesLandReady, { thread: 'auto', checkedCommit: commit })
        assert.strictEqual(queued.outcome, 'queued', queued.note)
        const landed = yield* settledLanding(kernel, 'auto')
        assert.strictEqual(landed.status, 'landed', landed.note ?? undefined)

        const events = yield* Ref.get(seen)
        assert.lengthOf(events, 1, 'one landing, one inbox entry')
        assert.strictEqual(events[0]?.kind, 'workspaces.autoLanded')
        assert.strictEqual(events[0]?.dedupeKey, `workspaces.autoLanded:${landed.id}`, 'keyed by the entry, so a replay is one row')
        assert.include(events[0]?.title ?? '', 'Landed')
        assert.include(events[0]?.body ?? '', 'To take it back', 'the entry says how to take the landing back')
      }).pipe(Effect.provide(services)),
    45_000,
  )

  it.live(
    'the same landing published twice is one row: both events carry the entry id',
    () =>
      Effect.gen(function* () {
        const seen = yield* Ref.make<ReadonlyArray<NotificationEvent>>([])
        const kernel = yield* workspaceKernel({ plugins: [runsPlugin(), recordingNotifications(seen)] })
        const notice = {
          thread: 'replayed',
          entryId: '9f2c1d7e-aaaa-bbbb-cccc-000000000001',
          title: 'Landed “work” on main',
          body: 'To take it back: `jj revert -r x --onto main`.',
        }
        yield* publishAutoLanded(notice).pipe(Effect.provideService(Kernel, kernel))
        yield* publishAutoLanded(notice).pipe(Effect.provideService(Kernel, kernel))

        const events = yield* Ref.get(seen)
        assert.lengthOf(events, 2)
        assert.strictEqual(events[1]?.dedupeKey, events[0]?.dedupeKey, 'the inbox dedupes on this key, so a replay stays one row')
        assert.include(events[0]?.dedupeKey ?? '', notice.entryId)
      }).pipe(Effect.provide(services)),
    30_000,
  )

  it.live(
    'a landing that parks is never announced as landed',
    () =>
      Effect.gen(function* () {
        const { root } = yield* initRepo
        const seen = yield* Ref.make<ReadonlyArray<NotificationEvent>>([])
        const kernel = yield* workspaceKernel({
          plugins: [runsPlugin(), integrationQueuePlugin({ requireChecks: true }), recordingNotifications(seen)],
        })
        const commit = yield* committed(kernel, root, 'parked')
        yield* kernel.invoke(workspacesAutoLand, { project: root, enabled: true })

        yield* kernel.invoke(workspacesLandReady, { thread: 'parked', checkedCommit: commit })
        const refused = yield* settledLanding(kernel, 'parked')
        assert.notStrictEqual(refused.status, 'landed', 'a project that declares no checks refuses the landing')
        // The queue's own refusal notice may be here already; Auto's may not.
        const announced = (yield* Ref.get(seen)).filter(event => event.kind === 'workspaces.autoLanded')
        assert.lengthOf(announced, 0, 'nothing landed, so nothing is announced as landed')
      }).pipe(Effect.provide(services)),
    45_000,
  )

  it.live(
    'a landing a person asked for posts nothing',
    () =>
      Effect.gen(function* () {
        const { root } = yield* initRepo
        const seen = yield* Ref.make<ReadonlyArray<NotificationEvent>>([])
        const kernel = yield* workspaceKernel({ plugins: [runsPlugin(), integrationQueuePlugin(), recordingNotifications(seen)] })
        yield* committed(kernel, root, 'person')

        yield* kernel.invokeEncoded('landing.enqueue', { source: 'thread', thread: 'person' })
        const landed = yield* settledLanding(kernel, 'person')
        assert.strictEqual(landed.status, 'landed', landed.note ?? undefined)
        assert.lengthOf(yield* Ref.get(seen), 0, 'Auto announces its own landings only')
      }).pipe(Effect.provide(services)),
    45_000,
  )
})
