import { assert, describe, it } from '@effect/vitest'
import { KeyIdentities } from '@notrecode/federation/identity'
import { Effect, Exit } from 'effect'
import { acceptClient, Bytes, type SecureSession, startClient } from '../src/channel.ts'
import { relayCryptoLayer } from '../src/channel.ts'

const rendezvous = 'rendezvous-for-channel-tests-0001'

/** Collects the records one side sends, so a test can deliver, drop, replay, reorder or tamper with them. */
const wire = () => {
  const records: Array<Uint8Array> = []
  return { records, write: (record: Uint8Array) => Effect.sync(() => void records.push(record)) }
}

const handshake = (
  options: {
    readonly mode?: 'pair' | 'resume'
    readonly clientSecret?: Uint8Array
    readonly hostSecret?: Uint8Array
    readonly rekeyEvery?: number
    readonly hostRekeyEvery?: number
    readonly recordBytes?: number
  } = {},
) =>
  Effect.gen(function* () {
    const identities = yield* KeyIdentities
    const installation = yield* identities.generate
    const mode = options.mode ?? 'resume'
    const pairing = mode === 'pair' ? { id: 'p_1', secret: options.clientSecret ?? new Uint8Array(32).fill(7) } : undefined
    const client = yield* startClient({
      rendezvous,
      installationDid: installation.did,
      mode,
      pairing,
      rekeyEvery: options.rekeyEvery,
      recordBytes: options.recordBytes,
    })
    const host = yield* acceptClient({
      hello: client.hello,
      rendezvous,
      identity: installation,
      rekeyEvery: options.hostRekeyEvery ?? options.rekeyEvery,
      pairingSecret: () => Effect.succeed(options.hostSecret ?? new Uint8Array(32).fill(7)),
    })
    const session = yield* client.finish(host.reply)

    return { installation, client: session, host: host.session, reply: host.reply, start: client }
  })

const send = (session: SecureSession, text: string) =>
  Effect.gen(function* () {
    const out = wire()
    yield* session.send(Bytes.fromText(text), out.write)

    const [record] = out.records
    if (record === undefined) throw new Error('no record written')
    return record
  })

describe('relay channel', () => {
  it.effect('derives matching keys both ways and binds both sides to one transcript', () =>
    Effect.gen(function* () {
      const { client, host } = yield* handshake()
      assert.strictEqual(client.transcriptHash, host.transcriptHash)
      assert.strictEqual(Bytes.toText(yield* host.open(yield* send(client, 'hello host'))), 'hello host')
      assert.strictEqual(Bytes.toText(yield* client.open(yield* send(host, 'hello device'))), 'hello device')
      const record = yield* send(client, 'secret frame')
      assert.isFalse(Bytes.toText(record).includes('secret frame'), 'a record never carries its plaintext')
    }).pipe(Effect.provide(relayCryptoLayer)),
  )

  it.effect('rejects a tampered record', () =>
    Effect.gen(function* () {
      const { client, host } = yield* handshake()
      const record = yield* send(client, 'transfer 1 coin')
      const tampered = Uint8Array.from(record)
      tampered[tampered.length - 1] = (tampered.at(-1) ?? 0) ^ 1
      const error = yield* Effect.flip(host.open(tampered))
      assert.strictEqual(error.reason, 'tampered')
    }).pipe(Effect.provide(relayCryptoLayer)),
  )

  it.effect('rejects a replayed, a skipped and a reflected record', () =>
    Effect.gen(function* () {
      const { client, host } = yield* handshake()
      const first = yield* send(client, 'one')
      const second = yield* send(client, 'two')
      const third = yield* send(client, 'three')
      yield* host.open(first)
      assert.strictEqual((yield* Effect.flip(host.open(first))).reason, 'replayed')
      assert.strictEqual((yield* Effect.flip(host.open(third))).reason, 'replayed', 'a skipped counter ends the session too')
      yield* host.open(second)
      // A record the device sent, bounced back at the device: its direction key differs, so it never authenticates.
      const echo = yield* send(client, 'echo')
      yield* client.open(yield* send(host, 'from host'))
      assert.isTrue(Exit.isFailure(yield* Effect.exit(client.open(echo))))
    }).pipe(Effect.provide(relayCryptoLayer)),
  )

  it.effect('refuses an installation that is not the pinned did', () =>
    Effect.gen(function* () {
      const identities = yield* KeyIdentities
      const pinned = yield* identities.generate
      const impostor = yield* identities.generate
      const client = yield* startClient({ rendezvous, installationDid: pinned.did, mode: 'resume' })
      const relayed = yield* acceptClient({ hello: client.hello, rendezvous, identity: impostor, pairingSecret: () => Effect.succeed(undefined) })
      const error = yield* Effect.flip(client.finish(relayed.reply))
      assert.strictEqual(error.reason, 'handshake')
      assert.include(error.message, 'not the paired')
    }).pipe(Effect.provide(relayCryptoLayer)),
  )

  it.effect('refuses a host answer whose ephemeral key was swapped on the way', () =>
    Effect.gen(function* () {
      const { start, reply } = yield* handshake()
      const swapped = yield* handshake()
      const forged = JSON.parse(Bytes.toText(reply))
      forged.e = JSON.parse(Bytes.toText(swapped.reply)).e
      const error = yield* Effect.flip(start.finish(Bytes.fromText(JSON.stringify(forged))))
      assert.include(error.message, 'signature does not match')
    }).pipe(Effect.provide(relayCryptoLayer)),
  )

  it.effect('a wrong pairing secret gives keys the installation cannot open', () =>
    Effect.gen(function* () {
      const { client, host } = yield* handshake({ mode: 'pair', clientSecret: new Uint8Array(32).fill(1), hostSecret: new Uint8Array(32).fill(2) })
      const error = yield* Effect.flip(host.open(yield* send(client, 'Pair')))
      assert.strictEqual(error.reason, 'tampered')
    }).pipe(Effect.provide(relayCryptoLayer)),
  )

  it.effect('ratchets the key every rekeyEvery records, in step on both sides', () =>
    Effect.gen(function* () {
      const { client, host } = yield* handshake({ rekeyEvery: 2 })
      for (const message of ['a', 'b', 'c', 'd', 'e', 'f', 'g']) assert.strictEqual(Bytes.toText(yield* host.open(yield* send(client, message))), message)
      // A host that does not ratchet opens records 0 and 1, then refuses record 2: the sender's key really changed there.
      const skewed = yield* handshake({ rekeyEvery: 2, hostRekeyEvery: 1_000 })
      yield* skewed.host.open(yield* send(skewed.client, 'a'))
      yield* skewed.host.open(yield* send(skewed.client, 'b'))
      assert.strictEqual((yield* Effect.flip(skewed.host.open(yield* send(skewed.client, 'c')))).reason, 'tampered')
    }).pipe(Effect.provide(relayCryptoLayer)),
  )

  /** The records of one message, written on a carrier that takes 40 bytes: 16 bytes of the message in each. */
  const partsOf = (session: SecureSession, text: string) =>
    Effect.gen(function* () {
      const out = wire()
      yield* session.send(Bytes.fromText(text), out.write)

      return out.records
    })
  const reader = (records: ReadonlyArray<Uint8Array>) => {
    const queue = [...records]
    return Effect.sync(() => queue.shift() ?? new Uint8Array())
  }
  const recordBytes = 40
  const long = 'a message of more than one record, whose é falls where two of them meet'

  it.effect('a message larger than a record is written in parts its carrier takes, and read whole', () =>
    Effect.gen(function* () {
      const { client, host } = yield* handshake({ recordBytes, rekeyEvery: 2 })
      const records = yield* partsOf(client, long)
      assert.isAbove(records.length, 3)
      for (const record of records) assert.isAtMost(record.length, recordBytes)
      const exact = yield* partsOf(client, 'x'.repeat(32))
      assert.lengthOf(exact, 2, 'a message that fills its records gets no empty one')
      const empty = yield* partsOf(client, '')
      assert.lengthOf(empty, 1)
      const next = reader([...records, ...exact, ...empty])
      assert.strictEqual(Bytes.toText(yield* host.receive(next)), long, 'across two key changes')
      assert.strictEqual(Bytes.toText(yield* host.receive(next)), 'x'.repeat(32))
      assert.strictEqual(Bytes.toText(yield* host.receive(next)), '')
    }).pipe(Effect.provide(relayCryptoLayer)),
  )

  it.effect('a relay can neither cut a message short, nor drop or join its parts', () =>
    Effect.gen(function* () {
      const flags = (record: Uint8Array | undefined, mask: number) => {
        const forged = Uint8Array.from(record ?? [])
        forged[0] = (forged[0] ?? 0) ^ mask
        return forged
      }
      // The first part, said to be the last one; then a whole message, said to have more behind it.
      const cut = yield* handshake({ recordBytes })
      const [first] = yield* partsOf(cut.client, long)
      assert.strictEqual((yield* Effect.flip(cut.host.receive(reader([flags(first, 0x80)])))).reason, 'tampered')
      const whole = yield* handshake({ recordBytes })
      const [short] = yield* partsOf(whole.client, 'short')
      assert.strictEqual((yield* Effect.flip(whole.host.receive(reader([flags(short, 0x80)])))).reason, 'tampered')
      const joined = yield* handshake({ recordBytes })
      const [one] = yield* partsOf(joined.client, 'one')
      assert.strictEqual((yield* Effect.flip(joined.host.receive(reader([flags(one, 0x40)])))).reason, 'tampered')
      const dropped = yield* handshake({ recordBytes })
      const [start, , ...rest] = yield* partsOf(dropped.client, long)
      assert.strictEqual((yield* Effect.flip(dropped.host.receive(reader([start ?? new Uint8Array(), ...rest])))).reason, 'replayed')
    }).pipe(Effect.provide(relayCryptoLayer)),
  )

  it.effect('a peer not proven yet sends one record at most, and a proven one stays under the limit', () =>
    Effect.gen(function* () {
      const early = yield* handshake({ recordBytes })
      const [part] = yield* partsOf(early.client, long)
      assert.strictEqual((yield* Effect.flip(early.host.open(part ?? new Uint8Array()))).reason, 'tampered')
      const { client, host } = yield* handshake({ recordBytes })
      const next = reader([...(yield* partsOf(client, 'x'.repeat(48))), ...(yield* partsOf(client, 'x'.repeat(49)))])
      assert.lengthOf(yield* host.receive(next, 48), 48)
      assert.strictEqual((yield* Effect.flip(host.receive(next, 48))).reason, 'too-large')
    }).pipe(Effect.provide(relayCryptoLayer)),
  )

  it.effect('a message whose writer stopped half way does not mix with the next one', () =>
    Effect.gen(function* () {
      const { client, host } = yield* handshake({ recordBytes })
      const out = wire()
      const stop = (record: Uint8Array) => (out.records.length < 2 ? out.write(record) : Effect.fail('the carrier went away' as const))
      assert.strictEqual(yield* Effect.flip(client.send(Bytes.fromText(long), stop)), 'the carrier went away')
      // The part that was not written took a number: the session ends there rather than read on.
      const after = yield* partsOf(client, 'the next message')
      assert.strictEqual((yield* Effect.flip(host.receive(reader([...out.records, ...after])))).reason, 'replayed')
    }).pipe(Effect.provide(relayCryptoLayer)),
  )
})
