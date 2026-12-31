import * as NodeServices from '@effect/platform-node/NodeServices'
import { assert, describe, it } from '@effect/vitest'
import { makeKernelWithBus } from '@notrecode/events-bus/testing'
import { CallerGrant, withInvocation } from '@notrecode/kernel/invocation'
import { Kernel, type KernelShape } from '@notrecode/kernel/kernel-service'
import { inboxList, type InboxItem } from '@notrecode/inbox/contracts'
import { makeInboxPlugin } from '@notrecode/inbox'
import { runsPlugin } from '@notrecode/runs'
import { threadsPlugin } from '@notrecode/threads'
import { SqlitePlatform } from '@notrecode/storage/platform-sqlite'
import { Effect, FileSystem, Layer, Path } from 'effect'
import { deviceLoginNotificationKinds, deviceLoginWaitingKind, notifyDeviceLoginWaiting } from '../src/device-login-notification.ts'

/**
 * M65 checks M62's claim end to end: a waiting account sign-in reaches its owner's inbox. The kinds the real inbox center
 * accepts are the list the `ai-accounts` entry declares for it (`deviceLoginNotificationKinds`), nothing the test writes by
 * hand; the notice is published as the `ai-accounts` service even from inside a person's call, and lands in the addressed
 * person's inbox only. The accounts plugin itself is not booted: the notice needs only the center, and booting it would
 * load the transport client into one more unit file (G15).
 */

const owner = { id: 'owner', kind: 'human' } as const
const alice = { id: 'alice', kind: 'human' } as const
const as = (participant: typeof owner | typeof alice) => withInvocation({ participant, scope: {}, correlationId: `device-login-${participant.id}` })

const kernelOf = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem
  const path = yield* Path.Path
  const root = yield* fs.makeTempDirectoryScoped({ prefix: 'notrecode-device-login-' })
  // Built in the test scope: the SQLite connection must outlive the kernel's setup, for every later call.
  const services = yield* Layer.build(Layer.mergeAll(NodeServices.layer, SqlitePlatform.node({ filename: path.join(root, 'inbox.db') })))
  return yield* makeKernelWithBus([
    threadsPlugin,
    runsPlugin(),
    makeInboxPlugin({ notificationOwner: owner, notificationKinds: deviceLoginNotificationKinds }),
  ]).pipe(Effect.provideContext(services))
})

const notices = (kernel: KernelShape, participant: typeof owner | typeof alice) =>
  kernel
    .invoke(inboxList, { status: 'all' as const })
    .pipe(as(participant))
    .pipe(Effect.map(listed => listed.items.filter((item: InboxItem) => item.notification?.kind === deviceLoginWaitingKind.id)))

describe('a waiting account sign-in', () => {
  it.live(
    'is accepted from the ai-accounts producer and reaches the inbox of the person it names',
    () =>
      Effect.scoped(
        Effect.gen(function* () {
          const kernel = yield* kernelOf
          const notice = { participant: alice.id, receipt: 'prv_0123456789abcdef', account: 'codex-linux', provider: 'codex' }
          // Raised inside alice's own call, carrying her grant: the notice still goes out as the producer, never as her.
          const receipt = yield* notifyDeviceLoginWaiting(notice).pipe(
            Effect.provideService(Kernel, kernel),
            as(alice),
            Effect.provideService(CallerGrant, new Set(['inbox.list'])),
          )
          assert.strictEqual(receipt._tag, 'Accepted', JSON.stringify(receipt))

          const [row, ...more] = yield* notices(kernel, alice)
          assert.lengthOf(more, 0)
          assert.strictEqual(row?.participant.id, alice.id)
          assert.strictEqual(row?.notification?.producer, 'ai-accounts')
          assert.strictEqual(row?.notification?.severity, 'blocking', 'a blocking kind, so quiet hours let it through')
          assert.include(row?.body, notice.receipt)
          assert.include(row?.body, 'notre accounts sign-in codex-linux')
          assert.lengthOf(yield* notices(kernel, owner), 0, 'addressed to alice, so not in the owner’s inbox')

          // The same login again is the same row.
          yield* notifyDeviceLoginWaiting(notice).pipe(Effect.provideService(Kernel, kernel))
          assert.lengthOf(yield* notices(kernel, alice), 1)
        }),
      ).pipe(Effect.provide(NodeServices.layer)),
    30_000,
  )
})
