import { makeKernelWithBus } from '@notrecode/events-bus/testing'
import * as NodeServices from '@effect/platform-node/NodeServices'
import { assert, describe, it } from '@effect/vitest'
import { definePlugin } from '@notrecode/kernel/plugin'
import { human } from '@notrecode/kernel-test/invocation'
import { reviewsAccept, reviewsPlugin } from '@notrecode/reviews'
import { awaitApproval, runKind, runsApprove, runsGet, runsPlugin, runsReject, runsStart } from '@notrecode/runs'
import { SqlitePlatform } from '@notrecode/storage/platform-sqlite'
import { threadsPlugin } from '@notrecode/threads'
import { threadsList } from '@notrecode/threads/contracts'
import { connect, type TransportClient } from '@notrecode/transport/client'
import { Deferred, Effect, FileSystem, Layer, Option, Path, Queue, Schema, type Scope, Stream } from 'effect'
import { Socket } from 'effect/socket'
import { relayCryptoLayer } from '../src/channel.ts'
import { type DeviceCredentials, pairDevice, RelaySocket } from '../src/client.ts'
import { devicesPair, devicesSelf, relayServe } from '../src/contracts.ts'
import { PairingLinks } from '../src/link.ts'
import { serveRelay } from '../src/node.ts'
import { relayPlugin } from '../src/plugin.ts'

/**
 * The vulnerability under test, end to end: a paired device holds `runs.start` and `runs.approve` in `@default`, so it
 * starts a run, the run parks on an approval, and the device answers its own approval — no person on the installation
 * ever sees the question. The fix makes approvals an owner-granted capability (`devices.pair { approve: true }`).
 */

/** `@default` is the real client set the runtime expands; `@admin` may pair and list devices. */
const expandExposure = (options: { readonly expose: ReadonlyArray<string> }) =>
  options.expose.flatMap(entry =>
    entry === '@default'
      ? ['runs.start', 'runs.approve', 'runs.reject', 'runs.get', 'reviews.accept', 'devices.self']
      : entry === '@admin'
        ? ['devices.pair', 'devices.list', 'devices.revoke']
        : [entry],
  )

const database = Layer.unwrap(
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem
    const path = yield* Path.Path

    return SqlitePlatform.node({ filename: path.join(yield* fs.makeTempDirectoryScoped(), 'relay.db') })
  }).pipe(Effect.provide(NodeServices.layer)),
)

/** The run kind the device starts: it parks on an approval, then reports who answered it. */
const approvalRunKind = 'test.approved-side-effect'

const approvalRun = (approved: Queue.Queue<string>, rejected: Queue.Queue<string>) =>
  definePlugin({
    id: 'test-appoval-run',
    version: '0.0.0',
    setup: Effect.succeed([
      ...runKind({
        kind: approvalRunKind,
        description: 'Waits for an approval, then runs the side effect it stood for.',
        // A test kind: it queues what it was told and spends nothing, so it declares itself safe for any exposed caller.
        startOperation: null,
        input: Schema.Struct({}),
        output: Schema.Struct({ approved: Schema.Boolean }),
        run: () =>
          Effect.gen(function* () {
            const decision = yield* awaitApproval('run a side effect on this machine', { onReject: 'return' })
            if (decision._tag === 'Rejected') {
              yield* Queue.offer(rejected, decision.by)
              return { approved: false }
            }
            yield* Queue.offer(approved, decision.by)

            return { approved: true }
          }),
      }),
    ]),
  })

const environment = Layer.mergeAll(database, NodeServices.layer, Socket.layerWebSocketConstructorGlobal, relayCryptoLayer)

const provided = <A, E, R extends Layer.Success<typeof environment> | Scope.Scope>(effect: Effect.Effect<A, E, R>) =>
  effect.pipe(Effect.scoped, Effect.provide(environment))

/** A relaying installation whose kernel serves the runs engine and the test run kind. */
const installation = Effect.gen(function* () {
  const approved = yield* Queue.unbounded<string>()
  const rejected = yield* Queue.unbounded<string>()
  const relay = yield* serveRelay()
  const kernel = yield* makeKernelWithBus([
    threadsPlugin,
    approvalRun(approved, rejected),
    runsPlugin(),
    reviewsPlugin(),
    relayPlugin({ url: relay.wsUrl, appUrl: 'https://app.notrecode.test/', expandExposure, revocationCheckSeconds: 1 }),
  ])
  const connected = yield* Deferred.make<void>()
  yield* kernel.stream(relayServe, {}).pipe(
    Stream.runForEach(event => (event._tag === 'Connected' ? Deferred.succeed(connected, undefined) : Effect.void)),
    Effect.forkScoped,
  )
  yield* Deferred.await(connected)

  /** A pairing link granting `grants` to the device; `approve` is the owner-granted approval capability. */
  const pair = (grants: ReadonlyArray<string>, approve: boolean) =>
    Effect.gen(function* () {
      const pairing = yield* kernel.invoke(devicesPair, { expose: grants, approve })

      const link = PairingLinks.parse(pairing.link)
      if (Option.isNone(link)) throw new Error(`unparseable pairing link ${pairing.link}`)
      return link.value
    })
  return { kernel, approved, rejected, pair }
})

const clientOf = (credentials: DeviceCredentials) =>
  connect(RelaySocket.url(credentials), { token: credentials.token }).pipe(Effect.provide(RelaySocket.layer(credentials)))

/** The guard a device's calls meet: its row is re-read, and an approval needs the owner's grant. */
const pairedDeviceGuard = 'paired-device'

/** Starts the run and asserts it parked; returns the run id. */
const startParked = (client: TransportClient, runId: string) =>
  Effect.gen(function* () {
    const started = yield* client.invoke(runsStart, { kind: approvalRunKind, input: {}, runId })

    assert.strictEqual(started.state, 'waitingApproval')
    return runId
  })

describe('the paired-device guard', () => {
  it.live(
    'sits on the device-reachable operations, not on every operation',
    () =>
      provided(
        Effect.gen(function* () {
          const { kernel } = yield* installation
          // The guard reads the caller: a paired device is a did:key, so explain the plan for one.
          const device = human('did:key:z6MkplanScopeTest', { correlationId: 'plan-scope' })
          const gated = (explanation: { readonly steps: ReadonlyArray<{ readonly contribution: string }> }) =>
            explanation.steps.some(step => step.contribution.endsWith(pairedDeviceGuard))

          // An operation a device cannot reach gains no relay step: no row read, no hook. (threads.list keeps its own
          // steps, such as the prepare that reads `@me` in Started by as the caller, M77.)
          const unreachable = yield* kernel.explain(threadsList, device)
          assert.deepStrictEqual(
            unreachable.steps.filter(step => step.contribution.startsWith('relay')).map(step => step.contribution),
            [],
            'threads.list is not in the device exposure: nothing from relay wraps it',
          )
          assert.isFalse(gated(unreachable))
          // `devices.self` and the approval operations still check the row and the grant.
          const reachable = yield* kernel.explain(devicesSelf, device)
          assert.isTrue(gated(reachable), 'devices.self is device-reachable')
          assert.isNotEmpty(
            reachable.steps.filter(step => step.contribution.startsWith('relay')),
            'relay steps are named for relay',
          )
          assert.isTrue(gated(yield* kernel.explain(runsApprove, device)), 'an approval always checks the grant')
          assert.isTrue(gated(yield* kernel.explain(reviewsAccept, device)), 'accepting a review always checks the grant')
        }),
      ),
    10_000,
  )
})

describe('a paired device answering its own parked approval', () => {
  it.live(
    'a device paired without the approval capability cannot approve the run it started',
    () =>
      provided(
        Effect.gen(function* () {
          const { approved, rejected, pair } = yield* installation
          const credentials = yield* pairDevice({ link: yield* pair(['@default'], false), name: 'phone' })
          const client = yield* clientOf(credentials)
          // The device row shows the missing capability: it has no approval grant.
          assert.isFalse((yield* client.invoke(devicesSelf, {})).approve)
          yield* startParked(client, 'run-self')
          const refused = yield* Effect.flip(client.invoke(runsApprove, { runId: 'run-self' }))
          // The kernel refusal names the recovery path: the owner pairs the device with `notre pair --approve`.
          assert.strictEqual(refused._tag, 'OperationDenied')
          assert.include(refused._tag === 'OperationDenied' ? refused.reason : '', 'notre pair --approve')
          assert.include(refused._tag === 'OperationDenied' ? refused.reason : '', 'notre runs approve')
          // The side effect never ran, and the run still waits for a person.
          assert.isTrue(Option.isNone(yield* Queue.poll(approved)))
          assert.strictEqual((yield* client.invoke(runsGet, { runId: 'run-self' })).state, 'waitingApproval')
          // Refusing a call grants nothing, so a rejection stays available to the device that started the run.
          const rejectedRun = yield* client.invoke(runsReject, { runId: 'run-self', reason: 'not on my machine' })
          assert.isTrue(rejectedRun.recorded)
          assert.strictEqual(yield* Queue.take(rejected), client.participant.id)
          assert.isTrue(Option.isNone(yield* Queue.poll(approved)))
        }),
      ),
    10_000,
  )

  it.live(
    'a device without the approval capability cannot accept a review either',
    () =>
      provided(
        Effect.gen(function* () {
          const { pair } = yield* installation
          const credentials = yield* pairDevice({ link: yield* pair(['@default'], false), name: 'phone' })
          const client = yield* clientOf(credentials)
          const refused = yield* Effect.flip(client.invoke(reviewsAccept, { reviewIds: ['review-self'] }))
          assert.strictEqual(refused._tag, 'OperationDenied', 'accepting a review decides a parked gate, like approving a run')
          assert.include(refused._tag === 'OperationDenied' ? refused.reason : '', 'notre pair --approve')
        }),
      ),
    10_000,
  )

  it.live(
    'a device the owner paired with `approve: true` may approve a run it started',
    () =>
      provided(
        Effect.gen(function* () {
          const { approved, pair } = yield* installation
          const credentials = yield* pairDevice({ link: yield* pair(['@default'], true), name: 'trusted phone' })
          const client = yield* clientOf(credentials)
          // The pairing carried the owner-granted capability onto the device row.
          assert.isTrue((yield* client.invoke(devicesSelf, {})).approve)
          yield* startParked(client, 'run-granted')
          const answered = yield* client.invoke(runsApprove, { runId: 'run-granted' })
          assert.isTrue(answered.recorded)
          assert.strictEqual(answered.run.state, 'completed')
          assert.strictEqual(yield* Queue.take(approved), client.participant.id)
        }),
      ),
    10_000,
  )
})
