import * as NodeSocket from '@effect/platform-node/NodeSocket'
import { assert, describe, it } from '@effect/vitest'
import { contribute } from '@notrecode/kernel/contribution'
import { makeKernel } from '@notrecode/kernel/kernel'
import { Kernel, type KernelShape } from '@notrecode/kernel/kernel-service'
import { defineOperation } from '@notrecode/kernel/operation'
import { definePlugin } from '@notrecode/kernel/plugin'
import { Effect, Exit, Fiber, Queue, Ref, Schedule, Schema, Scope, Stream } from 'effect'
import { connect } from '../src/client.ts'
import { ContractManifestSchema, contractManifest } from '../src/contracts.ts'
import { type Authenticated, layerStaticTokens, serve } from '../src/index.ts'

const alice: Authenticated = { participant: { id: 'alice', kind: 'human' }, scope: { project: 'p1' } }
const tokens = new Map([['alice-token', alice]])

const operationsContracts = defineOperation({
  id: 'operations.contracts',
  kind: 'query',
  input: Schema.Struct({ ids: Schema.optionalKey(Schema.Array(Schema.String)) }),
  output: ContractManifestSchema,
})

const Note = Schema.Struct({ cursor: Schema.String, text: Schema.String })
const SignedNote = Schema.Struct({ ...Note.fields, author: Schema.String })

/** The version the client was built with, and a later one: each asks no more and answers with a field more. */
const before = {
  save: defineOperation({ id: 'notes.save', kind: 'mutation', input: Schema.Struct({ text: Schema.String }), output: Note }),
  watch: defineOperation({ id: 'notes.watch', kind: 'subscription', input: Schema.Struct({ cursor: Schema.optionalKey(Schema.String) }), output: Note }),
}
const after = {
  save: defineOperation({
    id: 'notes.save',
    kind: 'mutation',
    input: Schema.Struct({ text: Schema.String, author: Schema.optionalKey(Schema.String) }),
    output: SignedNote,
  }),
  watch: defineOperation({ id: 'notes.watch', kind: 'subscription', input: before.watch.input, output: SignedNote }),
}
/** A version whose save cannot do without an author, and whose notes are numbered. */
const breaking = {
  save: defineOperation({
    id: 'notes.save',
    kind: 'mutation',
    input: Schema.Struct({ text: Schema.String, author: Schema.String }),
    output: SignedNote,
  }),
  watch: defineOperation({
    id: 'notes.watch',
    kind: 'subscription',
    input: before.watch.input,
    output: Schema.Struct({ ...SignedNote.fields, text: Schema.Number }),
  }),
}

const contractsPlugin = (asked: Ref.Ref<ReadonlyArray<string>>, served: typeof after | typeof before | typeof breaking) =>
  definePlugin({
    id: 'contracts',
    version: '1.0.0',
    operations: [operationsContracts],
    setup: Effect.succeed([
      contribute(operationsContracts).impl({
        name: 'impl',
        run: input =>
          Effect.andThen(
            Ref.update(asked, ids => [...ids, ...(input.ids ?? ['*'])]),
            contractManifest(Object.values(served).filter(operation => input.ids?.includes(operation.id) !== false)),
          ),
      }),
    ]),
  })

const oldNotes = definePlugin({
  id: 'notes',
  version: '1.0.0',
  operations: Object.values(before),
  setup: Effect.succeed([
    contribute(before.save).impl({ name: 'impl', run: input => Effect.succeed({ cursor: '1', text: input.text }) }),
    contribute(before.watch).impl({ name: 'impl', run: () => Stream.concat(Stream.make({ cursor: '1', text: 'old' }), Stream.never) }),
  ]),
})

const newNotes = definePlugin({
  id: 'notes',
  version: '2.0.0',
  operations: Object.values(after),
  setup: Effect.succeed([
    contribute(after.save).impl({ name: 'impl', run: input => Effect.succeed({ cursor: '1', text: input.text, author: input.author ?? 'nobody' }) }),
    contribute(after.watch).impl({
      name: 'impl',
      run: input => Stream.concat(Stream.make({ cursor: '2', text: `new after ${input.cursor ?? 'nothing'}`, author: 'bob' }), Stream.never),
    }),
  ]),
})

const breakingNotes = (ran: Ref.Ref<number>) =>
  definePlugin({
    id: 'notes',
    version: '3.0.0',
    operations: Object.values(breaking),
    setup: Effect.succeed([
      contribute(breaking.save).impl({
        name: 'impl',
        run: input =>
          Effect.as(
            Ref.update(ran, count => count + 1),
            { cursor: '1', text: input.text, author: input.author },
          ),
      }),
      contribute(breaking.watch).impl({ name: 'impl', run: () => Stream.make({ cursor: '1', text: 1, author: 'bob' }) }),
    ]),
  })

const notes = ['notes.save', 'notes.watch']

const serveNotes = (options: { readonly kernel: KernelShape; readonly port?: number; readonly expose?: ReadonlyArray<string> }) =>
  serve({ expose: options.expose ?? [...notes, 'operations.contracts'], port: options.port }).pipe(
    Effect.provideService(Kernel, options.kernel),
    Effect.provide(layerStaticTokens(tokens)),
  )

const refusalOf = (error: { readonly _tag: string; readonly message: string }) => {
  assert.strictEqual(error._tag === 'ProtocolError' && 'kind' in error ? error.kind : error._tag, 'contract')
  return error.message
}

describe('a contract that differs from the server’s', () => {
  it.layer(NodeSocket.layerWebSocketConstructor, { excludeTestServices: true })(it => {
    it.effect('a server that asks no more and answers no less is called, and compared once', () =>
      Effect.gen(function* () {
        const asked = yield* Ref.make<ReadonlyArray<string>>([])
        const server = yield* serveNotes({ kernel: yield* makeKernel([contractsPlugin(asked, after), newNotes]) })
        const client = yield* connect(server.wsUrl, { token: 'alice-token' })
        assert.deepStrictEqual(yield* client.invoke(before.save, { text: 'a' }), { cursor: '1', text: 'a' }, 'the unknown field is gone after decoding')
        assert.deepStrictEqual(yield* client.invoke(before.save, { text: 'b' }), { cursor: '1', text: 'b' })
        const first = yield* Stream.runCollect(Stream.take(client.stream(before.watch, {}), 1))
        assert.deepStrictEqual(Array.from(first), [{ cursor: '2', text: 'new after nothing' }])
        assert.deepStrictEqual(yield* client.invoke(after.save, { text: 'c' }), { cursor: '1', text: 'c', author: 'nobody' })
        assert.deepStrictEqual(yield* Ref.get(asked), notes, 'one question per drifted operation, none for a matching one')
      }),
    )

    it.effect('a server that would misread the call, or be misread, is refused before anything runs, and the refusal says why', () =>
      Effect.gen(function* () {
        const asked = yield* Ref.make<ReadonlyArray<string>>([])
        const ran = yield* Ref.make(0)
        const server = yield* serveNotes({ kernel: yield* makeKernel([contractsPlugin(asked, breaking), breakingNotes(ran)]) })
        const client = yield* connect(server.wsUrl, { token: 'alice-token' })
        assert.include(refusalOf(yield* Effect.flip(client.invoke(before.save, { text: 'a' }))), 'it.author is required')
        assert.include(refusalOf(yield* Effect.flip(Stream.runDrain(client.stream(before.watch, {})))), 'it.text has another type')
        assert.strictEqual(yield* Ref.get(ran), 0)
      }),
    )

    it.effect('a server that does not show its contracts, or shows others than it announced, is refused', () =>
      Effect.gen(function* () {
        const asked = yield* Ref.make<ReadonlyArray<string>>([])
        const kernel = yield* makeKernel([contractsPlugin(asked, before), newNotes])
        const closed = yield* connect((yield* serveNotes({ kernel, expose: notes })).wsUrl, { token: 'alice-token' })
        refusalOf(yield* Effect.flip(closed.invoke(before.save, { text: 'a' })))
        assert.deepStrictEqual(yield* Ref.get(asked), [])

        const lying = yield* connect((yield* serveNotes({ kernel })).wsUrl, { token: 'alice-token' })
        assert.include(refusalOf(yield* Effect.flip(lying.invoke(before.save, { text: 'a' }))), 'did not show the contract it announced')
      }),
    )

    it.effect('a running subscription resumes on an upgraded server, and calls go on meanwhile', () =>
      Effect.gen(function* () {
        const asked = yield* Ref.make<ReadonlyArray<string>>([])
        const oldScope = yield* Scope.make()
        const old = yield* serveNotes({ kernel: yield* makeKernel([contractsPlugin(asked, before), oldNotes]) }).pipe(Scope.provide(oldScope))
        const client = yield* connect(old.wsUrl, { token: 'alice-token', reconnect: Schedule.spaced('10 millis') })
        const received = yield* Queue.unbounded<string>()
        const running = yield* Effect.forkScoped(client.stream(before.watch, {}).pipe(Stream.runForEach(note => Queue.offer(received, note.text))))
        assert.strictEqual(yield* Queue.take(received), 'old')

        yield* Scope.close(oldScope, Exit.void)
        yield* serveNotes({ kernel: yield* makeKernel([contractsPlugin(asked, after), newNotes]), port: Number(new URL(old.url).port) })
        assert.strictEqual(yield* Queue.take(received), 'new after 1', 'resumed from its cursor on the new version')
        assert.strictEqual((yield* client.invoke(before.save, { text: 'still here' })).text, 'still here')
        yield* Fiber.interrupt(running)
      }),
    )

    it.effect('a hot reload that changes the contract under a live connection is compared again', () =>
      Effect.gen(function* () {
        const asked = yield* Ref.make<ReadonlyArray<string>>([])
        const ran = yield* Ref.make(0)
        const kernel = yield* makeKernel([contractsPlugin(asked, after), newNotes])
        const client = yield* connect((yield* serveNotes({ kernel })).wsUrl, { token: 'alice-token' })
        assert.strictEqual((yield* client.invoke(before.save, { text: 'a' })).text, 'a')
        const next = yield* kernel.reload([contractsPlugin(asked, breaking), breakingNotes(ran)])
        yield* Stream.runDrain(
          Stream.take(
            Stream.filter(client.generations, generation => generation.id === next.id),
            1,
          ),
        )
        assert.include(refusalOf(yield* Effect.flip(client.invoke(before.save, { text: 'b' }))), 'it.author is required')
        assert.strictEqual(yield* Ref.get(ran), 0)
      }),
    )
  })
})
