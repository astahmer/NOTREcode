import { makeKernelWithBus } from '@notrecode/events-bus/testing'
import * as NodeServices from '@effect/platform-node/NodeServices'
import { assert, describe, it } from '@effect/vitest'
import { Host } from '@notrecode/host'
import { makeInboxPlugin } from '@notrecode/inbox'
import { withInvocation } from '@notrecode/kernel/invocation'
import { human } from '@notrecode/kernel-test/invocation'
import { runsPlugin } from '@notrecode/runs'
import { SqlitePlatform } from '@notrecode/storage-sqlite'
import { threadsPlugin } from '@notrecode/threads'
import { webAccessRequests, webRequestAccess, webRequestStatus } from '@notrecode/web-auth/contracts'
import { webAuthPlugin } from '@notrecode/web-auth'
import { webAccessProducer, webAccessRequestKind } from '@notrecode/web-auth/notification'
import { Effect, FileSystem, Path, Queue } from 'effect'
import { type OsNotificationOutcome, osNotificationsPlugin } from '../src/index.ts'

const owner = human('owner')

/**
 * A `notify-send` on PATH that records each argv (one per line, NUL-free) and answers like libnotify 0.8: `--help`
 * lists `--action` when `actions` is on, and a call with actions prints `click`, as if that button was pressed.
 */
const fakeNotifySend = (options: { readonly actions: boolean; readonly click: string; readonly exit?: number }) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem
    const path = yield* Path.Path
    const bin = yield* fs.makeTempDirectoryScoped({ prefix: 'fake-notify-send-' })
    const log = path.join(bin, 'calls.log')
    const script = [
      '#!/bin/sh',
      `if [ "$1" = "--help" ]; then echo "Usage: notify-send [OPTION…] <SUMMARY> [BODY]"; ${options.actions ? 'echo "  -A, --action=[NAME=]Text"; ' : ''}exit 0; fi`,
      `printf '%s\\n' "$*" >> "${log}"`,
      `printf 'DBUS=%s\\n' "$DBUS_SESSION_BUS_ADDRESS" >> "${log}"`,
      `case "$*" in *--action=*) echo "${options.click}" ;; esac`,
      `exit ${String(options.exit ?? 0)}`,
      '',
    ].join('\n')
    const file = path.join(bin, 'notify-send')
    yield* fs.writeFileString(file, script)
    yield* fs.chmod(file, 0o755)

    const calls = fs.readFileString(log).pipe(
      Effect.map(text => text.split('\n').filter(line => line !== '')),
      Effect.catchTag('PlatformError', () => Effect.succeed([])),
    )
    return { bin, calls }
  })

const scenario = (
  title: string,
  fake: { readonly actions: boolean; readonly click: string; readonly exit?: number },
  body: (input: {
    readonly kernel: Effect.Success<ReturnType<typeof makeKernelWithBus>>
    readonly outcomes: Queue.Queue<OsNotificationOutcome>
    readonly calls: Effect.Effect<ReadonlyArray<string>>
  }) => Effect.Effect<void, unknown>,
) =>
  it.effect(
    title,
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem
        const path = yield* Path.Path
        const filename = path.join(yield* fs.makeTempDirectoryScoped(), 'web-app.db')
        const { bin, calls } = yield* fakeNotifySend(fake)
        const outcomes = yield* Queue.unbounded<OsNotificationOutcome>()
        const host = yield* Host
        // A Linux desktop session: PATH finds the fake first, and the bus address is what a systemd user service inherits.
        const linux = {
          ...host,
          platform: 'linux',
          env: Effect.succeed({ PATH: `${bin}:/usr/bin:/bin`, DBUS_SESSION_BUS_ADDRESS: 'unix:path=/run/user/1000/bus' }),
        }
        yield* Effect.gen(function* () {
          const kernel = yield* makeKernelWithBus([
            threadsPlugin,
            runsPlugin(),
            makeInboxPlugin({
              notificationKinds: [{ kind: webAccessRequestKind, owner: { id: webAccessProducer.id, kind: webAccessProducer.kind, installation: null } }],
              notificationOwner: owner.participant,
            }),
            webAuthPlugin({ ownerParticipant: owner.participant }),
            osNotificationsPlugin({ recipient: owner.participant, onOutcome: outcome => Queue.offer(outcomes, outcome).pipe(Effect.asVoid) }),
          ])
          yield* body({ kernel, outcomes, calls })
        }).pipe(Effect.provideService(Host, linux), Effect.provide(SqlitePlatform.node({ filename })))
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
    // Each case spawns the fake notifier two or three times; a loaded machine needs more than the 2 s default.
    10_000,
  )

describe('OS notifications through notify-send', () => {
  scenario(
    'Approve on the notification approves the request as the owner, after the operation re-checks it',
    { actions: true, click: 'approve' },
    ({ kernel, outcomes, calls }) =>
      Effect.gen(function* () {
        const created = yield* kernel.invoke(webRequestAccess, { name: '<a href="x">Laptop</a>', address: '203.0.113.9', host: '127.0.0.1:3000' })
        assert.deepStrictEqual(yield* Queue.take(outcomes), { _tag: 'Acted', action: 'approve', operation: 'web.approveAccess' })
        assert.strictEqual((yield* kernel.invoke(webRequestStatus, { requestId: created.requestId }))._tag, 'Approved')
        const [shown, bus, followUp] = yield* calls
        assert.strictEqual(
          shown,
          `--app-name=notrecode --urgency=critical --expire-time=300000 --action=approve=Approve --action=deny=Deny -- Someone asks to sign in to 127.0.0.1:3000 · ${created.matchCode} ${created.matchCode}`,
        )
        assert.strictEqual(bus, 'DBUS=unix:path=/run/user/1000/bus', 'the session bus reaches the notifier')
        assert.include(followUp, 'Approve: Someone asks to sign in')
        const everything = (yield* calls).join('\n')
        assert.notInclude(everything, created.requestId, 'the browser’s secret request id never reaches the notification')
        assert.notInclude(everything, 'notre approve', 'neither does a command line')
      }),
  )

  scenario('Deny refuses the request', { actions: true, click: 'deny' }, ({ kernel, outcomes }) =>
    Effect.gen(function* () {
      const created = yield* kernel.invoke(webRequestAccess, { address: '203.0.113.9' })
      assert.deepStrictEqual(yield* Queue.take(outcomes), { _tag: 'Acted', action: 'deny', operation: 'web.denyAccess' })
      assert.strictEqual((yield* kernel.invoke(webRequestStatus, { requestId: created.requestId }))._tag, 'Denied')
    }),
  )

  scenario(
    'a notify-send without --action shows a plain notification whose click runs nothing',
    { actions: false, click: 'approve' },
    ({ kernel, outcomes, calls }) =>
      Effect.gen(function* () {
        yield* kernel.invoke(webRequestAccess, { address: '203.0.113.9' })
        assert.deepStrictEqual(yield* Queue.take(outcomes), { _tag: 'Shown', backend: 'NotifySend' })
        assert.notInclude((yield* calls)[0] ?? '', '--action')
        assert.strictEqual((yield* kernel.invoke(webAccessRequests, {}).pipe(withInvocation(owner))).requests.length, 1, 'still pending')
      }),
  )

  scenario('a notifier that cannot reach the session bus degrades to the inbox', { actions: true, click: '', exit: 1 }, ({ kernel, outcomes }) =>
    Effect.gen(function* () {
      yield* kernel.invoke(webRequestAccess, { address: '203.0.113.9' })
      const outcome = yield* Queue.take(outcomes)
      assert.strictEqual(outcome._tag, 'Unavailable')
      assert.strictEqual((yield* kernel.invoke(webAccessRequests, {}).pipe(withInvocation(owner))).requests.length, 1, 'still pending')
    }),
  )
})
