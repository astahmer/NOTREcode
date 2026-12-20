import * as NodeSocket from '@effect/platform-node/NodeSocket'
import { assert, describe, it } from '@effect/vitest'
import { contribute } from '@notrecode/kernel/contribution'
import { makeKernel } from '@notrecode/kernel/kernel'
import { Kernel } from '@notrecode/kernel/kernel-service'
import { defineOperation } from '@notrecode/kernel/operation'
import { definePlugin } from '@notrecode/kernel/plugin'
import { Effect, Fiber, Schema } from 'effect'
import { Socket } from 'effect/socket'
import { decodeServerFrame, encodeClientFrame } from '../src/protocol.ts'
import { type Authenticated, layerStaticTokens, serve } from '../src/index.ts'

/** A call whose work runs on a fiber something else on the server interrupts: the caller never sent a Cancel. */
const interrupted = defineOperation({ id: 'test.interrupted.invoke', kind: 'query', input: Schema.Struct({}), output: Schema.String })

/** A call that only ends when its caller cancels it. */
const hang = defineOperation({ id: 'test.interrupted.hang', kind: 'query', input: Schema.Struct({}), output: Schema.String })

const plugin = definePlugin({
  id: 'interrupted-fixtures',
  version: '1.0.0',
  operations: [interrupted, hang],
  setup: Effect.succeed([
    contribute(hang).impl({ name: 'impl', run: () => Effect.never }),
    contribute(interrupted).impl({
      name: 'impl',
      run: () =>
        Effect.gen(function* () {
          const work = yield* Effect.forkDetach(Effect.never)
          yield* Fiber.interrupt(work)
          return yield* Fiber.join(work)
        }),
    }),
  ]),
})

const alice: Authenticated = { participant: { id: 'alice', kind: 'human' }, scope: { project: 'p1' } }

const connect = Effect.gen(function* () {
  const kernel = yield* makeKernel([plugin])
  const server = yield* serve({ expose: [interrupted.id, hang.id], port: 0 }).pipe(
    Effect.provideService(Kernel, kernel),
    Effect.provide(layerStaticTokens(new Map([['alice-token', alice]]))),
  )
  const socket = yield* Socket.makeWebSocket(server.wsUrl)
  const pull = yield* Socket.readerString(socket)
  const writer = yield* socket.writer
  yield* writer.write(encodeClientFrame({ _tag: 'Hello', token: 'alice-token', protocol: { min: 2, max: 2 } }))
  const [welcome] = yield* pull
  assert.strictEqual((yield* decodeServerFrame(welcome ?? ''))._tag, 'Welcome')

  return { pull, writer }
})

describe('a call interrupted on the server', () => {
  it.layer(NodeSocket.layerWebSocketConstructor, { excludeTestServices: true })(it => {
    it.effect('answers a Failure frame instead of nothing when the client did not cancel it', () =>
      Effect.gen(function* () {
        const { pull, writer } = yield* connect
        yield* writer.write(encodeClientFrame({ _tag: 'Invoke', id: 'i1', operation: interrupted.id, input: {} }))
        // Before the fix an interrupt-only cause matched neither branch of the answer, so no frame ever came.
        const [raw] = yield* pull.pipe(Effect.timeoutOrElse({ duration: '3 seconds', orElse: () => Effect.succeed(['silence']) }))
        assert.notStrictEqual(raw, 'silence', 'the caller is answered')
        const frame = yield* decodeServerFrame(raw ?? '')
        assert.strictEqual(frame._tag, 'Failure')
        if (frame._tag !== 'Failure') return
        assert.strictEqual(frame.id, 'i1')
        assert.strictEqual(frame.error._tag, 'OperationFailed')
      }),
    )

    it.effect('still answers nothing for a call the client cancelled', () =>
      Effect.gen(function* () {
        const { pull, writer } = yield* connect
        yield* writer.write(encodeClientFrame({ _tag: 'Invoke', id: 'h1', operation: hang.id, input: {} }))
        yield* writer.write(encodeClientFrame({ _tag: 'Cancel', id: 'h1' }))
        yield* writer.write(encodeClientFrame({ _tag: 'Ping', id: 'p1' }))
        // Frames are handled in order, so the Pong comes after anything the Cancel could have produced.
        const [raw] = yield* pull
        assert.strictEqual((yield* decodeServerFrame(raw ?? ''))._tag, 'Pong')
      }),
    )
  })
})
