import * as NodeSocket from '@effect/platform-node/NodeSocket'
import { assert, describe, it } from '@effect/vitest'
import { makeKernel } from '@notrecode/kernel/kernel'
import { Kernel, type KernelShape } from '@notrecode/kernel/kernel-service'
import { Effect, Option, Ref, Schema } from 'effect'
import { Socket } from 'effect/socket'
import { connect } from '../src/client.ts'
import { type Authenticated, type Exposure, layerStaticTokens, serve } from '../src/index.ts'
import { decodeClientFrame, decodeServerFrame, encodeClientFrame, legacyProtocol, negotiate, ProtocolRange, supportedProtocol } from '../src/protocol.ts'
import { makeFixtures, secretRead } from './fixtures.ts'

const alice: Authenticated = { participant: { id: 'alice', kind: 'human' }, scope: { project: 'p1' } }
const tokens = new Map([['alice-token', alice]])

const exposed: Exposure = ['secret.read']

/** The transport cohorts a rolling upgrade actually runs: the frames before negotiation, both ends of it, and the newest. */
const cohortLegacy = { min: 1, max: 1 }
const cohortBoth = { min: 1, max: 2 }
const cohortFlow = { min: 2, max: 2 }
const cohortNewest = { min: 2, max: 3 }
const cohortFuture = { min: 4, max: 4 }

const decodeRange = Schema.decodeUnknownOption(Schema.fromJsonString(ProtocolRange))

const serveKernel = (options: { readonly kernel: KernelShape; readonly protocol?: ProtocolRange }) =>
  serve({ expose: exposed, protocol: options.protocol }).pipe(Effect.provideService(Kernel, options.kernel), Effect.provide(layerStaticTokens(tokens)))

const start = () =>
  Effect.gen(function* () {
    const fixtures = yield* makeFixtures
    const kernel = yield* makeKernel([fixtures.plugin])
    const server = yield* serveKernel({ kernel })

    return { ...fixtures, kernel, server }
  })

/**
 * A raw socket: write these frames as the first thing on the wire, read the server's one handshake answer — and, for a
 * refused handshake only, the close that follows it. A refused handshake carries no dispatch, so an `Invoke` written
 * with it must never run.
 */
const rawHandshake = (url: string, frames: ReadonlyArray<string>, options: { readonly readClose?: boolean } = {}) =>
  Effect.gen(function* () {
    const socket = yield* Socket.makeWebSocket(url)
    const pull = yield* Socket.readerString(socket)
    const writer = yield* socket.writer
    yield* Effect.forEach(frames, frame => writer.write(frame), { discard: true })
    const [first] = yield* pull
    const frame = yield* decodeServerFrame(first)
    const close = options.readClose === true ? (yield* Effect.flip(pull)).reason : undefined

    return { first: frame, close }
  }).pipe(Effect.scoped)

describe('a protocol range on the wire', () => {
  it('accepts every ordered range and refuses an inverted one as malformed', () => {
    for (const valid of [cohortLegacy, cohortBoth, cohortFlow, cohortNewest, cohortFuture, { min: 1, max: 9 }]) {
      assert.isTrue(Schema.is(ProtocolRange)(valid), `${valid.min}–${valid.max} is a range`)
      assert.deepStrictEqual(Option.getOrThrow(decodeRange(JSON.stringify(valid))), valid)
    }
    // An inverted range names no version at all: it is malformed, not a legitimate request for nothing.
    for (const inverted of [
      { min: 3, max: 1 },
      { min: 2, max: 1 },
      { min: 2, max: 0 },
    ]) {
      assert.isFalse(Schema.is(ProtocolRange)(inverted), `${inverted.min}–${inverted.max} is inverted`)
      assert.isTrue(Option.isNone(decodeRange(JSON.stringify(inverted))), `${inverted.min}–${inverted.max} does not decode`)
    }
    // The positive-integer checks are still there, and a single version is still a range.
    for (const notPositive of [
      { min: 0, max: 1 },
      { min: 1, max: 0 },
      { min: -1, max: -1 },
      { min: 1.5, max: 2 },
    ]) {
      assert.isFalse(Schema.is(ProtocolRange)(notPositive))
    }
    assert.isTrue(Schema.is(ProtocolRange)({ min: 2, max: 2 }))
  })

  it.effect('a Hello carrying an inverted range is an undecodable frame, never a version request', () =>
    Effect.gen(function* () {
      const inverted = encodeClientFrame({ _tag: 'Hello', token: 'token', protocol: supportedProtocol })
      const invertedRange = JSON.stringify({ _tag: 'Hello', token: 'token', protocol: { min: 3, max: 1 } })
      assert.isTrue(invertedRange !== inverted)
      assert.strictEqual((yield* Effect.flip(decodeClientFrame(invertedRange)))._tag, 'SchemaError')
      // The frame before negotiation existed still decodes: no range means version 1, not an invalid range.
      assert.deepStrictEqual(yield* decodeClientFrame(JSON.stringify({ _tag: 'Hello', token: 'token' })), { _tag: 'Hello', token: 'token' })
      assert.strictEqual(legacyProtocol.max, 1)
    }),
  )

  it('negotiates the highest version both ranges contain, and none when they are disjoint', () => {
    assert.strictEqual(negotiate(supportedProtocol, cohortLegacy), 1)
    assert.strictEqual(negotiate(supportedProtocol, cohortBoth), 2)
    assert.strictEqual(negotiate(supportedProtocol, cohortFlow), 2)
    assert.strictEqual(negotiate(supportedProtocol, cohortNewest), 3)
    assert.strictEqual(negotiate(supportedProtocol, cohortFuture), undefined)
    assert.strictEqual(negotiate(cohortLegacy, cohortBoth), 1, 'the older end wins when the server speaks one version')
    assert.strictEqual(negotiate(cohortNewest, cohortBoth), 2)
    assert.strictEqual(negotiate(cohortFuture, cohortNewest), undefined)
  })
})

describe('a rolling upgrade over a loopback socket', () => {
  it.layer(NodeSocket.layerWebSocketConstructor, { excludeTestServices: true })(it => {
    it.effect('each real cohort is welcomed at the highest version both speak; the legacy cohort gets no version-2 extras', () =>
      Effect.gen(function* () {
        const installation = yield* start()
        const welcomeFor = (protocol: ProtocolRange) =>
          rawHandshake(installation.server.wsUrl, [encodeClientFrame({ _tag: 'Hello', token: 'alice-token', protocol })])

        const legacy = yield* welcomeFor(cohortLegacy)
        assert.strictEqual(legacy.first._tag, 'Welcome')
        if (legacy.first._tag !== 'Welcome') return assert.fail('the legacy cohort is welcomed')
        assert.strictEqual(legacy.first.protocol, 1)
        assert.isUndefined(legacy.first.contracts, 'version 1 has no contract fingerprints')
        assert.isUndefined(legacy.first.limits, 'version 1 has no connection limits')

        const both = yield* welcomeFor(cohortBoth)
        assert.strictEqual(both.first._tag, 'Welcome')
        assert.strictEqual(both.first._tag === 'Welcome' ? both.first.protocol : undefined, 2)
        assert.isDefined(both.first._tag === 'Welcome' ? both.first.contracts : undefined)

        const newest = yield* welcomeFor(cohortNewest)
        assert.strictEqual(newest.first._tag === 'Welcome' ? newest.first.protocol : undefined, 3)

        // The same cohort over the real client: it reads the version the server chose, then runs an operation.
        const client = yield* connect(installation.server.wsUrl, { token: 'alice-token', protocol: cohortLegacy })
        assert.strictEqual(yield* client.protocol, 1)
        assert.strictEqual(yield* client.invoke(secretRead, {}), 'secret')
        assert.strictEqual(yield* Ref.get(installation.secretReads), 1)
      }),
    )

    it.effect('a disjoint future cohort is refused with the server range and an upgrade hint, and nothing dispatches', () =>
      Effect.gen(function* () {
        const installation = yield* start()
        const refused = yield* rawHandshake(
          installation.server.wsUrl,
          [
            encodeClientFrame({ _tag: 'Hello', token: 'alice-token', protocol: cohortFuture }),
            encodeClientFrame({ _tag: 'Invoke', id: 'r1', operation: secretRead.id, input: {} }),
          ],
          { readClose: true },
        )
        assert.strictEqual(refused.first._tag, 'Incompatible')
        if (refused.first._tag !== 'Incompatible') return assert.fail('a disjoint cohort is told it is incompatible')
        assert.deepStrictEqual(refused.first.supported, supportedProtocol)
        assert.include(refused.first.hint, '1–3')
        assert.include(refused.first.hint, 'upgrade the server', 'a client from the future needs a newer server, or its older peer')
        assert.deepInclude(refused.close, { _tag: 'SocketCloseError', code: 4426 })

        // The client surfaces the same refusal as a version error carrying the server's hint, and runs nothing.
        const failure = yield* Effect.flip(connect(installation.server.wsUrl, { token: 'alice-token', protocol: cohortFuture }))
        assert.strictEqual(failure._tag, 'ProtocolError')
        assert.include(failure.message, '1–3')
        assert.include(failure.hint, 'upgrade the server')
        assert.strictEqual(yield* Ref.get(installation.secretReads), 0, 'no operation runs on a refused handshake')
      }),
    )

    it.effect('an inverted range is rejected as an undecodable Hello, not answered as a no-overlap with a hint', () =>
      Effect.gen(function* () {
        const installation = yield* start()
        // Written as text: the encoder refuses an inverted range, which is the other half of this test.
        const inverted = JSON.stringify({ _tag: 'Hello', token: 'alice-token', protocol: { min: 3, max: 1 } })
        const refused = yield* rawHandshake(
          installation.server.wsUrl,
          [inverted, encodeClientFrame({ _tag: 'Invoke', id: 'r1', operation: secretRead.id, input: {} })],
          { readClose: true },
        )
        assert.strictEqual(refused.first._tag, 'Rejected', 'a malformed range is a malformed frame')
        if (refused.first._tag !== 'Rejected') return assert.fail('a malformed range is rejected')
        assert.include(refused.first.reason, 'undecodable first frame')
        assert.notInclude(refused.first.reason, '1–3', 'a refused handshake reveals no supported range')
        assert.deepInclude(refused.close, { _tag: 'SocketCloseError', code: 4401 })
        assert.strictEqual(yield* Ref.get(installation.secretReads), 0)

        // A valid but unrecognized token on a disjoint cohort is still an auth refusal: auth runs before version.
        const unauthenticated = yield* rawHandshake(
          installation.server.wsUrl,
          [encodeClientFrame({ _tag: 'Hello', token: 'stolen', protocol: cohortFuture })],
          { readClose: true },
        )
        assert.strictEqual(unauthenticated.first._tag, 'Rejected')
        assert.include(unauthenticated.first._tag === 'Rejected' ? unauthenticated.first.reason : '', 'unknown token')
        assert.deepInclude(unauthenticated.close, { _tag: 'SocketCloseError', code: 4401 })
      }),
    )

    it.effect('a server that speaks only the newest version refuses a legacy cohort and names the client upgrade', () =>
      Effect.gen(function* () {
        const fixtures = yield* makeFixtures
        const kernel = yield* makeKernel([fixtures.plugin])
        const server = yield* serveKernel({ kernel, protocol: cohortNewest })
        const refused = yield* rawHandshake(server.wsUrl, [encodeClientFrame({ _tag: 'Hello', token: 'alice-token', protocol: cohortLegacy })], {
          readClose: true,
        })
        assert.strictEqual(refused.first._tag, 'Incompatible')
        if (refused.first._tag !== 'Incompatible') return assert.fail('a legacy cohort is told it is incompatible')
        assert.deepStrictEqual(refused.first.supported, cohortNewest)
        assert.include(refused.first.hint, 'upgrade the client')
        assert.deepInclude(refused.close, { _tag: 'SocketCloseError', code: 4426 })

        const welcome = yield* rawHandshake(server.wsUrl, [encodeClientFrame({ _tag: 'Hello', token: 'alice-token', protocol: cohortNewest })])
        assert.strictEqual(welcome.first._tag === 'Welcome' ? welcome.first.protocol : undefined, 3)
      }),
    )
  })
})
