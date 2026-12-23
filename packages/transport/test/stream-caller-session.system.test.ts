import * as NodeSocket from '@effect/platform-node/NodeSocket'
import { assert, describe, it } from '@effect/vitest'
import { contribute } from '@notrecode/kernel/contribution'
import { OperationDenied } from '@notrecode/kernel/errors'
import { CallerSession, CurrentInvocation } from '@notrecode/kernel/invocation'
import { makeKernel } from '@notrecode/kernel/kernel'
import { Kernel } from '@notrecode/kernel/kernel-service'
import { defineOperation } from '@notrecode/kernel/operation'
import { definePlugin } from '@notrecode/kernel/plugin'
import { Deferred, Effect, Exit, Layer, Option, PubSub, Queue, Ref, Schema, Stream } from 'effect'
import { connect, type TransportClient } from '../src/client.ts'
import { type Authenticated, type Exposure, layerStaticTokens, serve, Unauthenticated } from '../src/index.ts'

/**
 * What one element reports about the caller it was produced for: whether a `CallerSession` was available, and the
 * authority that session answers with. A private stream must report the authenticated session its connection holds, on
 * its initial read as much as on every element after it — never the local process's default, and never a wider grant.
 */
const SessionReport = Schema.Struct({
  seq: Schema.Number,
  via: Schema.Literals(['session', 'none', 'refused']),
  participant: Schema.String,
  grant: Schema.Array(Schema.String),
  owner: Schema.Boolean,
})

/** The unary half of the pair: the same session a stream must see, reached over one call. */
const sessionUnary = defineOperation({ id: 'test.session.unary', kind: 'query', input: Schema.Struct({}), output: SessionReport })

/** A private subscription: no fanout contract, so the transport runs it for this subscriber alone. It resumes. */
const sessionPrivate = defineOperation({
  id: 'test.session.private',
  kind: 'subscription',
  input: Schema.Struct({ cursor: Schema.optionalKey(Schema.Number) }),
  output: SessionReport,
  resume: {
    cursor: output => String(output.seq),
    from: (input, cursor) => ({ ...input, cursor: Number(cursor) }),
  },
})

/** A live feed the transport runs once and fans out: its source belongs to no single subscriber, so to no session. */
const sessionShared = defineOperation({
  id: 'test.session.shared',
  kind: 'subscription',
  input: Schema.Struct({}),
  output: SessionReport,
  fanout: true,
})

/** What an operation reports for the caller that reached it: the session's own answer, or that no session exists. */
const report =
  (operationId: string) =>
  (seq: number): Effect.Effect<typeof SessionReport.Type> =>
    Effect.gen(function* () {
      const session = yield* CallerSession
      const invocation = yield* CurrentInvocation
      const anonymous = { seq, via: 'none' as const, participant: invocation.participant.id, grant: [], owner: false }
      if (session === undefined) return anonymous
      const checked = yield* Effect.option(session.check(operationId))

      if (Option.isNone(checked)) return { ...anonymous, via: 'refused' as const }
      const { participant, grant, owner } = checked.value
      return { seq, via: 'session' as const, participant: participant.id, grant: [...(grant ?? [])].sort(), owner }
    })

/** Everything this server serves: the pair a private stream must see, plus the fanout feed it must not. */
const grantedIds = ['test.session.unary', 'test.session.private', 'test.session.shared'] as const

/** One journal per installation: what the two feeds published, in order, and whether the shared run started. */
const makeInstallation = Effect.fn('test installation')(function* (options: {
  readonly tokens: ReadonlyMap<string, Authenticated>
  readonly expose: Exposure
}) {
  const privateItems: Array<number> = []
  const privateBus = yield* PubSub.unbounded<number>()
  const sharedBus = yield* PubSub.unbounded<number>()
  const sharedRuns = yield* Ref.make(0)
  const sharedStarted = yield* Deferred.make<void>()

  const plugin = definePlugin({
    id: 'stream-caller-session-fixtures',
    version: '1.0.0',
    operations: [sessionUnary, sessionPrivate, sessionShared],
    setup: Effect.succeed([
      contribute(sessionUnary).impl({ name: 'impl', run: () => report(sessionUnary.id)(0) }),
      contribute(sessionPrivate).impl({
        name: 'impl',
        run: input =>
          Stream.unwrap(
            Effect.gen(function* () {
              // Subscribe before slicing the journal: a publish reaches the backlog and the subscription in one step.
              const live = yield* PubSub.subscribe(privateBus)

              const after = input.cursor ?? 0
              const backlog = privateItems.filter(seq => seq > after)
              const last = backlog.at(-1) ?? after
              return Stream.fromIterable(backlog).pipe(
                Stream.concat(Stream.fromSubscription(live).pipe(Stream.filter(seq => seq > last))),
                Stream.mapEffect(report(sessionPrivate.id)),
              )
            }),
          ),
      }),
      contribute(sessionShared).impl({
        name: 'impl',
        run: () =>
          Stream.unwrap(
            Effect.gen(function* () {
              const live = yield* PubSub.subscribe(sharedBus)
              yield* Ref.update(sharedRuns, runs => runs + 1)
              yield* Deferred.succeed(sharedStarted, undefined)

              return Stream.fromSubscription(live).pipe(Stream.mapEffect(report(sessionShared.id)))
            }),
          ),
      }),
    ]),
  })

  const kernel = yield* makeKernel([plugin])
  const server = yield* serve({ expose: options.expose, credentialRecheck: '20 millis' }).pipe(
    Effect.provideService(Kernel, kernel),
    Effect.provide(layerStaticTokens(options.tokens)),
  )

  const publishPrivate = (seq: number) =>
    Effect.sync(() => {
      privateItems.push(seq)
      PubSub.publishUnsafe(privateBus, seq)
    })
  return {
    server,
    sharedRuns,
    sharedStarted,
    publishPrivate,
    publishShared: (seq: number) => PubSub.publish(sharedBus, seq).pipe(Effect.asVoid),
  }
})

const refused = (reason: string) => new Unauthenticated({ reason })

const alice: Authenticated = {
  participant: { id: 'alice', kind: 'human' },
  scope: { project: 'p1' },
  owner: true,
  granted: new Set(grantedIds),
}

/** A guest credential whose ceiling is its whole grant: it may read the private feed and nothing else. */
const guest = (revoked: Ref.Ref<boolean>): Authenticated => ({
  participant: { id: 'guest', kind: 'human' },
  scope: { project: 'p1' },
  ceiling: new Set(['test.session.private']),
  recheck: Effect.flatMap(Ref.get(revoked), gone => (gone ? Effect.fail(refused('this paired device was revoked')) : Effect.void)),
})

describe('a private remote stream rechecks its own authenticated session', () => {
  it.layer(Layer.mergeAll(NodeSocket.layerWebSocketConstructor), { excludeTestServices: true })(it => {
    it.effect('a private stream sees the same session and authority as the unary call beside it', () =>
      Effect.gen(function* () {
        const installation = yield* makeInstallation({ tokens: new Map([['alice-token', alice]]), expose: grantedIds })
        const client = yield* connect(installation.server.wsUrl, { token: 'alice-token' })

        const call = yield* client.invoke(sessionUnary, {})
        assert.strictEqual(call.via, 'session', 'a unary call reaches its operation with the connection’s session')
        assert.strictEqual(call.participant, 'alice')
        assert.isTrue(call.owner)

        const seen = yield* Queue.unbounded<typeof SessionReport.Type>()
        yield* client.stream(sessionPrivate, {}).pipe(
          Stream.runForEach(value => Queue.offer(seen, value)),
          Effect.forkScoped,
        )
        yield* installation.publishPrivate(1)
        const element = yield* Queue.take(seen)
        assert.strictEqual(element.via, 'session', 'the private stream produces its first element for the same session, not the local default')
        assert.deepStrictEqual(
          { participant: element.participant, grant: element.grant, owner: element.owner },
          { participant: call.participant, grant: call.grant, owner: call.owner },
          'the stream and the call beside it see one authority',
        )
        assert.deepStrictEqual(element.grant, [...grantedIds].sort())
      }),
    )

    it.effect('the shared source of a fanout feed never sees a subscriber’s session', () =>
      Effect.gen(function* () {
        const installation = yield* makeInstallation({ tokens: new Map([['alice-token', alice]]), expose: grantedIds })
        const client = yield* connect(installation.server.wsUrl, { token: 'alice-token' })
        const seen = yield* Queue.unbounded<typeof SessionReport.Type>()
        yield* client.stream(sessionShared, {}).pipe(
          Stream.runForEach(value => Queue.offer(seen, value)),
          Effect.forkScoped,
        )
        yield* Deferred.await(installation.sharedStarted)
        yield* installation.publishShared(1)
        const element = yield* Queue.take(seen)
        assert.strictEqual(element.via, 'none', 'a shared run belongs to no subscriber, so it carries no subscriber session')
        assert.strictEqual(yield* Ref.get(installation.sharedRuns), 1)
      }),
    )

    it.effect('each connection keeps its own session: revoking one ends only its subscription', () =>
      Effect.gen(function* () {
        const revoked = yield* Ref.make(false)
        const installation = yield* makeInstallation({
          tokens: new Map([
            ['alice-token', alice],
            ['guest-token', guest(revoked)],
          ]),
          expose: grantedIds,
        })
        const aliceClient = yield* connect(installation.server.wsUrl, { token: 'alice-token' })
        const guestClient = yield* connect(installation.server.wsUrl, { token: 'guest-token' })
        // Unbounded signal queue: one exit per stream, so two subscriptions need two entries.
        const ended = yield* Queue.unbounded<Exit.Exit<void, unknown>>()
        const aliceSeen = yield* Queue.unbounded<typeof SessionReport.Type>()
        const guestSeen = yield* Queue.unbounded<typeof SessionReport.Type>()
        const watch = (client: TransportClient, into: Queue.Queue<typeof SessionReport.Type>) =>
          client.stream(sessionPrivate, {}).pipe(
            Stream.runForEach(value => Queue.offer(into, value)),
            Effect.exit,
            Effect.flatMap(exit => Queue.offer(ended, exit)),
            Effect.forkScoped,
          )
        yield* watch(aliceClient, aliceSeen)
        yield* watch(guestClient, guestSeen)

        yield* installation.publishPrivate(1)
        const [first, second] = [yield* Queue.take(aliceSeen), yield* Queue.take(guestSeen)]
        assert.strictEqual(first.participant, 'alice', 'the first connection sees its own identity on the private stream')
        assert.strictEqual(second.participant, 'guest', 'the second connection sees its own identity, not the first’s')
        assert.deepStrictEqual(second.grant, ['test.session.private'], 'a ceiling stays the whole grant: no widening to the exposure')
        assert.isFalse(second.owner, 'a paired device is not the installation owner')

        yield* Ref.set(revoked, true)
        // Two streams, one refusal: the subscriber whose credential was revoked is the only one that ends.
        const guestEnd = yield* Queue.take(ended)
        const found = Exit.isFailure(guestEnd) ? Option.getOrUndefined(Exit.findErrorOption(guestEnd)) : undefined
        assert.instanceOf(found, OperationDenied, 'the revoked subscriber’s stream ends with a denial')
        assert.strictEqual(found instanceof OperationDenied ? found.by : 'none', 'credential', 'the credential, not the exposure, stopped holding')
        assert.include(found instanceof OperationDenied ? found.reason : '', 'revoked')

        // A peer that still holds its credential keeps receiving: one revoked subscriber cuts one subscription.
        yield* installation.publishPrivate(2)
        const kept = yield* Queue.take(aliceSeen)
        assert.deepStrictEqual({ seq: kept.seq, participant: kept.participant, via: kept.via }, { seq: 2, participant: 'alice', via: 'session' })
        assert.strictEqual(yield* Queue.size(ended), 0, 'the subscriber whose credential holds is still open')
        assert.strictEqual(yield* Queue.size(guestSeen), 0, 'the revoked subscriber received nothing after the element it had')
      }),
    )

    it.effect('a private stream resumes under the grant it reconnects with, and a denied credential is refused', () =>
      Effect.gen(function* () {
        const installation = yield* makeInstallation({ tokens: new Map([['alice-token', alice]]), expose: grantedIds })
        yield* installation.publishPrivate(1)
        yield* installation.publishPrivate(2)
        yield* installation.publishPrivate(3)

        const client = yield* connect(installation.server.wsUrl, { token: 'alice-token' })
        const seen = yield* Queue.unbounded<typeof SessionReport.Type>()
        // The cursor is the last element the consumer received before it reconnected: the resumed read is a new stream.
        yield* client.stream(sessionPrivate, { cursor: 2 }).pipe(
          Stream.runForEach(value => Queue.offer(seen, value)),
          Effect.forkScoped,
        )
        const resumed = yield* Queue.take(seen)
        assert.strictEqual(resumed.seq, 3, 'the stream resumes after the cursor, replaying nothing')
        assert.strictEqual(resumed.via, 'session', 'the resumed read is produced for the same authenticated session')
        assert.strictEqual(resumed.participant, 'alice')
        assert.isTrue(resumed.owner, 'a resume never falls back to the local owner: the session says who this is')

        yield* installation.publishPrivate(4)
        const next = yield* Queue.take(seen)
        assert.deepStrictEqual({ seq: next.seq, via: next.via }, { seq: 4, via: 'session' })

        // A token this server knows nothing about never opens a connection, so it never opens a subscription either.
        const unknown = yield* connect(installation.server.wsUrl, { token: 'unknown-token' }).pipe(Effect.flip)
        assert.instanceOf(unknown, Unauthenticated, 'an unknown token is refused before any stream runs')

        // A credential that stopped holding is refused by the credential, not by the exposure.
        const revoked = yield* Ref.make(true)
        const denied = yield* makeInstallation({ tokens: new Map([['guest-token', guest(revoked)]]), expose: grantedIds })
        const guestClient = yield* connect(denied.server.wsUrl, { token: 'guest-token' })
        const end = yield* Deferred.make<Exit.Exit<void, unknown>>()
        const sink = yield* Queue.unbounded<typeof SessionReport.Type>()
        yield* guestClient.stream(sessionPrivate, {}).pipe(
          Stream.runForEach(value => Queue.offer(sink, value)),
          Effect.exit,
          Effect.flatMap(exit => Deferred.succeed(end, exit)),
          Effect.forkScoped,
        )
        const exit = yield* Deferred.await(end)
        const cut = Exit.isFailure(exit) ? Option.getOrUndefined(Exit.findErrorOption(exit)) : undefined
        assert.instanceOf(cut, OperationDenied)
        assert.strictEqual(cut instanceof OperationDenied ? cut.by : 'none', 'credential')
      }),
    )
  })
})
