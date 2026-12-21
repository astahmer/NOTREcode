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
import { webAccessRequests, webRequestAccess } from '@notrecode/web-auth/contracts'
import { webAuthPlugin } from '@notrecode/web-auth'
import { webAccessProducer, webAccessRequestKind } from '@notrecode/web-auth/notification'
import { Effect, FileSystem, Path, Queue } from 'effect'
import { type OsNotificationOutcome, osNotificationsPlugin } from '../src/index.ts'

const owner = human('owner')

/**
 * A `forward` script that records each call's argv on one line and exits with `exit`: the stand-in for `ntfy publish`
 * or `mail`, which the person configures and which does its own delivery.
 */
const fakeForward = (options: { readonly exit?: number }) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem
    const path = yield* Path.Path
    const bin = yield* fs.makeTempDirectoryScoped({ prefix: 'fake-forward-' })
    const log = path.join(bin, 'calls.log')
    const script = ['#!/bin/sh', `printf '%s\\n' "$*" >> "${log}"`, `exit ${String(options.exit ?? 0)}`, ''].join('\n')
    const file = path.join(bin, 'forward')
    yield* fs.writeFileString(file, script)
    yield* fs.chmod(file, 0o755)

    const calls = fs.readFileString(log).pipe(
      Effect.map(text => text.split('\n').filter(line => line !== '')),
      Effect.catchTag('PlatformError', () => Effect.succeed([])),
    )
    return { file, calls }
  })

const scenario = (
  title: string,
  fake: { readonly exit?: number },
  body: (input: {
    readonly kernel: Effect.Success<ReturnType<typeof makeKernelWithBus>>
    readonly outcomes: Queue.Queue<OsNotificationOutcome>
    readonly calls: Effect.Effect<ReadonlyArray<string>>
    readonly script: string
  }) => Effect.Effect<void, unknown>,
) =>
  it.effect(
    title,
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem
        const path = yield* Path.Path
        const filename = path.join(yield* fs.makeTempDirectoryScoped(), 'web-app.db')
        const { file, calls } = yield* fakeForward(fake)
        const outcomes = yield* Queue.unbounded<OsNotificationOutcome>()
        const host = yield* Host
        // No desktop session at all: on this platform no notifier exists, so only the forward command can deliver.
        const windows = {
          ...host,
          platform: 'win32',
          env: Effect.succeed({ PATH: '/usr/bin:/bin' }),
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
            osNotificationsPlugin({
              recipient: owner.participant,
              forward: [file, 'publish', 'topic', '{title} | {message}'],
              onOutcome: outcome => Queue.offer(outcomes, outcome).pipe(Effect.asVoid),
            }),
          ])
          yield* body({ kernel, outcomes, calls, script: file })
        }).pipe(Effect.provideService(Host, windows), Effect.provide(SqlitePlatform.node({ filename })))
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
    // Each case spawns the forward script once; a loaded machine needs more than the 2 s default.
    10_000,
  )

describe('OS notifications forwarded through a command', () => {
  scenario('a forward command receives the title and the match code as argv, and the request stays pending', {}, ({ kernel, outcomes, calls }) =>
    Effect.gen(function* () {
      const created = yield* kernel.invoke(webRequestAccess, { address: '203.0.113.9', host: '127.0.0.1:3000' })
      assert.deepStrictEqual(yield* Queue.take(outcomes), { _tag: 'Shown', backend: 'Command' })
      const lines = yield* calls
      assert.deepStrictEqual(lines, [`publish topic Someone asks to sign in to 127.0.0.1:3000 · ${created.matchCode} | ${created.matchCode}`])
      const everything = lines.join('\n')
      assert.notInclude(everything, created.requestId, 'the browser’s secret request id never reaches the forward command')
      assert.strictEqual((yield* kernel.invoke(webAccessRequests, {}).pipe(withInvocation(owner))).requests.length, 1, 'still pending in the inbox')
    }),
  )

  scenario('a forward command that fails names itself and the request stays in the inbox', { exit: 3 }, ({ kernel, outcomes, script }) =>
    Effect.gen(function* () {
      yield* kernel.invoke(webRequestAccess, { address: '203.0.113.9' })
      assert.deepStrictEqual(yield* Queue.take(outcomes), { _tag: 'Unavailable', reason: `${script} exited with 3` })
      assert.strictEqual((yield* kernel.invoke(webAccessRequests, {}).pipe(withInvocation(owner))).requests.length, 1, 'still pending')
    }),
  )
})
