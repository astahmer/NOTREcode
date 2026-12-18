import * as NodeServices from '@effect/platform-node/NodeServices'
import { assert, describe, it } from '@effect/vitest'
import { layoutPlugin } from '@notrecode/docklayout/plugin'
import { Kernel, type KernelShape } from '@notrecode/kernel/kernel-service'
import { makeKernel } from '@notrecode/kernel/kernel'
import { temporaryDatabase } from '@notrecode/kernel-test/database'
import { exposureOf } from '@notrecode/runtime/exposure'
import { ClientFrame, layerStaticTokens, ServerFrame, serveSocket } from '@notrecode/transport'
import { Cause, Effect, Layer, Queue, Schema } from 'effect'
import type { NonEmptyReadonlyArray } from 'effect/Array'
import { Socket } from 'effect/socket'
import { viewsOperations } from '../src/contracts.ts'
import { viewsPlugin } from '../src/plugin.ts'

/**
 * Who may call the views operations (executor-brief hard rule 1): a full interactive client (`@ui`: the web app, the
 * TUI) and nobody else. A bare `@default` token (a paired phone, a script) and a guest invited into one thread are
 * refused by the transport for every one of them, reads included: the views name the installation's projects.
 */

const services = Layer.provideMerge(temporaryDatabase('views-authz.db'), NodeServices.layer)

const tokens = new Map([['token', { participant: { id: 'someone', kind: 'human' as const }, scope: {} }]])

/** Two ends of an in-memory socket, as a relay channel looks to the frame protocol. */
const socketPair = Effect.gen(function* () {
  const toServer = yield* Queue.unbounded<string, Cause.Done>()
  const toClient = yield* Queue.unbounded<string, Cause.Done>()
  const closed = new Socket.SocketError({ reason: new Socket.SocketCloseError({ code: 1000 }) })
  const reader = (inbox: Queue.Queue<string, Cause.Done>) =>
    Effect.succeed({
      pull: Queue.takeAll(inbox).pipe(Effect.catchTag('Done', () => Effect.fail(closed))),
      upgrade: () => Effect.fail(new Socket.SocketError({ reason: new Socket.SocketUpgradeError({}) })),
    })
  const write =
    (outbox: Queue.Queue<string, Cause.Done>) =>
    (chunk: Uint8Array | string | Socket.CloseEvent): Effect.Effect<void, Socket.SocketError> => {
      if (Socket.isCloseEvent(chunk)) return Effect.sync(() => void Queue.endUnsafe(outbox))
      const text = typeof chunk === 'string' ? chunk : new TextDecoder().decode(chunk)
      return Queue.offer(outbox, text).pipe(Effect.flatMap(offered => (offered ? Effect.void : Effect.fail(closed))))
    }
  const writer = (outbox: Queue.Queue<string, Cause.Done>) =>
    Effect.succeed({
      write: write(outbox),
      writeAll: (chunks: NonEmptyReadonlyArray<string | Uint8Array>) => Effect.forEach(chunks, chunk => write(outbox)(chunk), { discard: true }),
    })

  return {
    server: Socket.make({ reader: reader(toServer), writer: writer(toClient) }),
    send: (frame: ClientFrame) => Queue.offer(toServer, Schema.encodeSync(Schema.fromJsonString(ClientFrame))(frame)).pipe(Effect.orDie),
    read: () => Queue.take(toClient).pipe(Effect.flatMap(Schema.decodeUnknownEffect(Schema.fromJsonString(ServerFrame)))),
  }
})

const serve = (kernel: KernelShape, expose: ReadonlyArray<string>) =>
  Effect.gen(function* () {
    const pair = yield* socketPair
    const exposure = exposureOf({ expose, operations: yield* kernel.operations })
    yield* serveSocket({ socket: pair.server, connectionId: 'c1', expose: exposure }).pipe(
      Effect.provideService(Kernel, kernel),
      Effect.provide(layerStaticTokens(tokens)),
      Effect.forkScoped,
    )
    yield* pair.send({ _tag: 'Hello', token: 'token' })
    assert.strictEqual((yield* pair.read())._tag, 'Welcome')

    return pair
  })

/** A valid input for each operation: the refusal must come from the exposure, never from a bad input. */
const inputs = new Map<string, Schema.Json>([
  ['views.list', {}],
  ['views.watch', {}],
  ['views.create', { name: 'Ops' }],
  ['views.update', { id: 'main', name: 'Home' }],
  ['views.switch', { id: 'main' }],
  ['views.move', { id: 'main', to: 0 }],
  ['views.remove', { id: 'main' }],
  ['views.enable', {}],
  ['views.disable', {}],
  ['views.devices.list', {}],
  ['views.devices.set', { device: 'web-tablet', views: 'off' }],
  ['views.presets.list', {}],
  ['views.presets.get', { name: 'Focus' }],
  ['views.presets.save', { name: 'Focus' }],
  ['views.presets.apply', { name: 'Focus' }],
  ['views.presets.remove', { name: 'Focus' }],
  ['views.presets.export', { name: 'Focus' }],
  [
    'views.presets.import',
    {
      file: {
        format: 'notrecode.views.preset',
        version: 1,
        name: 'Focus',
        workspace: { enabled: true, active: 'main', views: [{ id: 'main', name: 'Main', color: '#3b82f6', projects: [], layout: null, projectScope: false }] },
      },
    },
  ],
])

describe('views authz', () => {
  it('serves every views operation to a full interactive client only', () => {
    for (const operation of viewsOperations) assert.deepStrictEqual(operation.exposure, ['ui'], operation.id)
    assert.deepStrictEqual([...inputs.keys()].toSorted(), viewsOperations.map(operation => operation.id).toSorted())
  })

  it.effect('the transport refuses each views operation to a @default token and to a guest, and serves views.list to @ui', () =>
    Effect.gen(function* () {
      const kernel = yield* makeKernel([layoutPlugin(), viewsPlugin()])
      for (const expose of [['@default'], ['@guest']]) {
        const refused = yield* serve(kernel, expose)
        for (const [index, operation] of viewsOperations.entries()) {
          yield* refused.send({
            _tag: operation.kind === 'subscription' ? 'Stream' : 'Invoke',
            id: `r${index}`,
            operation: operation.id,
            input: inputs.get(operation.id) ?? {},
          })
          const answer = yield* refused.read()
          assert.strictEqual(answer._tag, 'Failure', `${operation.id} must not answer ${expose.join()}`)
          if (answer._tag === 'Failure') assert.strictEqual(answer.error._tag, 'OperationDenied', `${operation.id} is refused, not failed`)
        }
      }
      const served = yield* serve(kernel, ['@ui'])
      yield* served.send({ _tag: 'Invoke', id: 'ok', operation: 'views.list', input: {} })
      const answer = yield* served.read()
      assert.strictEqual(answer._tag, 'Result')
    }).pipe(Effect.scoped, Effect.provide(services)),
  )
})
