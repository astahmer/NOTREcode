import { assert, describe, it } from '@effect/vitest'
import { artifactsList } from '@notrecode/artifacts/contracts'
import { DropCryptoLayer, DropFailure, dropAccept, dropKeysRegister, dropList, dropOpen, dropSend, dropTargets, openEnvelope, seal } from '@notrecode/drop'
import { inboxList } from '@notrecode/inbox/contracts'
import { contribute } from '@notrecode/kernel/contribution'
import { type Invocation, withInvocation } from '@notrecode/kernel/invocation'
import { type KernelShape } from '@notrecode/kernel/kernel-service'
import { defineOperation } from '@notrecode/kernel/operation'
import { definePlugin } from '@notrecode/kernel/plugin'
import { participantsSet } from '@notrecode/participants/contracts'
import { Effect, Redacted, Schema } from 'effect'
import { KeyAgreement } from 'effect/crypto'
import { Base64, Base64Url } from 'effect/encoding'
import { TestClock } from 'effect/testing'
import { as, bob, carol, createThread, dropKernel, dropServices, root, rowsIn, setupMembers, shareThread } from './harness.ts'

const dropId = 'drp_0123456789abcdef'

const keyPair = Effect.gen(function* () {
  const agreement = yield* KeyAgreement.KeyAgreement
  return yield* agreement.generateKeyPair(KeyAgreement.x25519)
}).pipe(Effect.provide(DropCryptoLayer))

const publicKeyOf = (pair: KeyAgreement.KeyPair<KeyAgreement.X25519>) => KeyAgreement.toBytes(pair.publicKey).pipe(Effect.map(Base64Url.encode))
const privateKeyOf = (pair: KeyAgreement.KeyPair<KeyAgreement.X25519>) => KeyAgreement.toBytes(pair.privateKey).pipe(Effect.map(Base64Url.encode))

const send = (kernel: KernelShape, who: Invocation, input: typeof dropSend.input.Type) => kernel.invoke(dropSend, input).pipe(withInvocation(who))
const open = (kernel: KernelShape, who: Invocation, id: string) => kernel.invoke(dropOpen, { id }).pipe(withInvocation(who))
const list = (kernel: KernelShape, who: Invocation, box: 'inbox' | 'outbox' = 'inbox') => kernel.invoke(dropList, { box }).pipe(withInvocation(who))
const targets = (kernel: KernelShape, who: Invocation, thread: string) => kernel.invoke(dropTargets, { thread }).pipe(withInvocation(who))
const registerKey = (kernel: KernelShape, who: Invocation, key: string) => kernel.invoke(dropKeysRegister, { key }).pipe(withInvocation(who))

const refusalOf = <A>(effect: Effect.Effect<A, unknown>) =>
  Effect.gen(function* () {
    const result = yield* Effect.exit(effect)
    if (result._tag === 'Success') return yield* Effect.die('expected the drop to be refused')
    const failure = result.cause.reasons.find(reason => reason._tag === 'Fail')
    if (failure === undefined || failure._tag !== 'Fail') return yield* Effect.die('expected a typed refusal')

    // SAFETY: every drop operation this test calls declares DropFailure as its error, and the reason is asserted after.
    return failure.error as DropFailure
  })

/** A thread root owns, with bob allowed to read it: the shape every participant test authorizes through. */
const threadFor = (kernel: KernelShape) =>
  Effect.gen(function* () {
    yield* setupMembers(kernel)
    const thread = yield* createThread(kernel)
    yield* shareThread(kernel, root, thread.id, 'bob', ['read'])

    return thread.id
  })

const sealedFor = (options: { recipientKey: string; recipient?: string; expiresAt: number; plaintext: string }) =>
  seal({
    recipientKey: options.recipientKey,
    header: { v: 1, dropId, recipient: options.recipient ?? 'bob', kind: 'secret', expiresAt: options.expiresAt },
    plaintext: new TextEncoder().encode(options.plaintext),
  }).pipe(Effect.provide(DropCryptoLayer))

/** The real `secrets.set` contract, implemented by a fixture store so accept can be proven without a keyring. */
const secretsSet = defineOperation({
  id: 'secrets.set',
  kind: 'mutation',
  input: Schema.Struct({
    value: Schema.RedactedFromValue(Schema.String),
    alias: Schema.optionalKey(Schema.String),
    for: Schema.optionalKey(Schema.String),
    replace: Schema.optionalKey(Schema.Literal(true)),
  }),
  output: Schema.Struct({ alias: Schema.String, reference: Schema.String, store: Schema.String, location: Schema.String }),
})

const secretStoreFixture = () => {
  const written: Array<string> = []
  const plugin = definePlugin({
    id: 'secret-store-fixture',
    version: '1.0.0',
    operations: [secretsSet],
    setup: Effect.succeed([
      contribute(secretsSet).impl({
        name: 'fixture',
        strength: 'default',
        run: input =>
          Effect.sync(() => {
            const alias = input.alias ?? `${(input.for ?? 'DROP').toUpperCase()}_API_KEY`
            written.push(Redacted.value(input.value))
            return { alias, reference: `secret:${alias}`, store: 'fixture', location: 'memory' }
          }),
      }),
    ]),
  })
  return { plugin, written }
}

/** `presence.list` as the presence plugin answers it, read by id: drop takes no dependency on presence. */
const presenceList = defineOperation({
  id: 'presence.list',
  kind: 'query',
  input: Schema.Struct({ thread: Schema.String }),
  output: Schema.Struct({ watchers: Schema.Array(Schema.Struct({ participant: Schema.String, kind: Schema.String })) }),
})

const watching = (watchers: ReadonlyArray<{ readonly participant: string; readonly kind: string }>) =>
  definePlugin({
    id: 'presence-fixture',
    version: '1.0.0',
    operations: [presenceList],
    setup: Effect.succeed([contribute(presenceList).impl({ name: 'fixture', run: () => Effect.succeed({ watchers }) })]),
  })

describe('drop core', () => {
  it.effect('a text drop reaches the participant, with its metadata in the list and the text only in open', () =>
    Effect.gen(function* () {
      const kernel = yield* dropKernel()
      yield* TestClock.setTime(10_000)
      const thread = yield* threadFor(kernel)
      const text = 'meet at the pier at 9'
      const sent = yield* send(kernel, root, {
        target: { kind: 'participant', thread, participant: 'bob' },
        payload: { kind: 'text', text },
        note: 'from the build',
      })
      assert.deepInclude(sent.drop, { from: 'root', to: 'bob', kind: 'text', status: 'delivered', viewOnce: false, note: 'from the build' })
      assert.strictEqual(sent.drop.size, text.length)

      const inbox = yield* kernel.invoke(inboxList, { status: 'all' }).pipe(withInvocation(bob))
      assert.lengthOf(inbox.items, 1)
      assert.include(inbox.items[0]?.title ?? '', 'sent you a text')
      assert.notInclude(inbox.items[0]?.body ?? '', text)
      assert.notInclude(inbox.items[0]?.body ?? '', 'pier')
      // One neutral row carrying the declared kind, its subject the drop the recipient opens by id.
      const notice = inbox.items[0]?.notification
      assert.strictEqual(notice?.kind, 'drop.received')
      assert.deepStrictEqual(notice?.subject, { kind: 'drop', id: sent.drop.id, thread })

      const inboxDrops = yield* list(kernel, bob)
      assert.deepStrictEqual(
        inboxDrops.drops.map(drop => drop.id),
        [sent.drop.id],
      )
      assert.notInclude(JSON.stringify(inboxDrops), text, 'the list is metadata only')

      const opened = yield* open(kernel, bob, sent.drop.id)
      assert.deepInclude(opened.drop, { id: sent.drop.id, status: 'opened' })
      assert.deepStrictEqual(opened.payload, { kind: 'text', text })
      assert.strictEqual((yield* list(kernel, root, 'outbox')).drops[0]?.status, 'opened')
    }).pipe(Effect.provide(dropServices())),
  )

  it.effect('a secret sealed to the recipient opens only for them, once, and never lands in an output or a row', () =>
    Effect.gen(function* () {
      const sentinel = 'drop-sentinel-never-print-7f3a'
      const kernel = yield* dropKernel()
      yield* TestClock.setTime(1_000)
      const thread = yield* threadFor(kernel)
      const pair = yield* keyPair
      const recipientKey = yield* publicKeyOf(pair)
      yield* registerKey(kernel, bob, recipientKey)
      const envelope = yield* sealedFor({ recipientKey, expiresAt: 61_000, plaintext: sentinel })
      const sent = yield* send(kernel, root, {
        target: { kind: 'participant', thread, participant: 'bob' },
        payload: { kind: 'secret', envelope },
        note: 'the passphrase',
        id: dropId,
        expiresAt: 61_000,
      })
      assert.deepInclude(sent.drop, { kind: 'secret', viewOnce: true, size: 0 })

      const stored = JSON.stringify(yield* rowsIn('drops'))
      assert.notInclude(stored, sentinel, 'the plaintext never reaches the drops table')
      assert.notInclude(JSON.stringify(yield* rowsIn('drop_events')), sentinel)

      const inbox = yield* kernel.invoke(inboxList, { status: 'all' }).pipe(withInvocation(bob))
      assert.include(inbox.items[0]?.title ?? '', 'sent you a secret')
      assert.notInclude(JSON.stringify(inbox.items), sentinel)
      assert.notInclude(JSON.stringify(yield* list(kernel, bob)), sentinel)
      assert.notInclude(JSON.stringify(yield* targets(kernel, root, thread)), sentinel)

      assert.strictEqual((yield* refusalOf(open(kernel, root, sent.drop.id))).reason, 'forbidden', 'the sender is not the recipient')
      assert.strictEqual((yield* refusalOf(open(kernel, carol, sent.drop.id))).reason, 'forbidden', 'another participant is not the recipient')

      const opened = yield* open(kernel, bob, sent.drop.id)
      if (opened.payload.kind !== 'secret') return yield* Effect.die('expected a secret payload')
      const plaintext = yield* openEnvelope({
        privateKey: yield* privateKeyOf(pair),
        envelope: opened.payload.envelope,
        expect: { dropId, recipient: 'bob', expiresAt: 61_000 },
      }).pipe(Effect.provide(DropCryptoLayer))
      assert.strictEqual(new TextDecoder().decode(plaintext), sentinel, 'only the recipient key opens it')
      assert.strictEqual((yield* refusalOf(open(kernel, bob, sent.drop.id))).reason, 'not-found', 'a one-time secret is gone after its first open')
    }).pipe(Effect.provide(dropServices())),
  )

  it.effect('accepting a secret decrypts it with the installation key and stores it, returning only the reference', () =>
    Effect.gen(function* () {
      const pair = yield* keyPair
      const privateKey = yield* privateKeyOf(pair)
      const fixture = secretStoreFixture()
      const env = { NOTRECODE_SECRET_DROP_KEY: privateKey }
      return yield* Effect.gen(function* () {
        const sentinel = 'drop-accept-sentinel-42c1'
        const kernel = yield* dropKernel({ env, extra: [fixture.plugin] })
        yield* TestClock.setTime(1_000)
        const thread = yield* threadFor(kernel)
        yield* registerKey(kernel, bob, yield* publicKeyOf(pair))
        const envelope = yield* sealedFor({ recipientKey: yield* publicKeyOf(pair), expiresAt: 61_000, plaintext: sentinel })
        const sent = yield* send(kernel, root, {
          target: { kind: 'participant', thread, participant: 'bob' },
          payload: { kind: 'secret', envelope },
          id: dropId,
          expiresAt: 61_000,
        })

        const accepted = yield* kernel.invoke(dropAccept, { id: sent.drop.id, alias: 'FROM_ROOT', confirm: true }).pipe(withInvocation(bob))
        assert.strictEqual(accepted.reference, 'secret:FROM_ROOT')
        assert.strictEqual(accepted.store, 'fixture')
        assert.notInclude(JSON.stringify(accepted), sentinel, 'accept answers a reference, never the value')
        assert.deepStrictEqual(
          fixture.written.map(value => (value === sentinel ? 'the sentinel' : 'another value')),
          ['the sentinel'],
        )

        const stored = JSON.stringify(yield* rowsIn('drops'))
        assert.notInclude(stored, sentinel)
        assert.notInclude(stored, 'drop-accept-sentinel', 'the envelope is cleared after acceptance')
        assert.strictEqual((yield* refusalOf(open(kernel, bob, sent.drop.id))).reason, 'not-found')
        const again = yield* Effect.exit(kernel.invoke(dropAccept, { id: sent.drop.id, confirm: true }).pipe(withInvocation(bob)))
        assert.strictEqual(again._tag, 'Failure')
      }).pipe(Effect.provide(dropServices({ env, extra: [fixture.plugin] })))
    }),
  )

  it.effect('an expired drop is refused and swept before its payload is readable', () =>
    Effect.gen(function* () {
      const kernel = yield* dropKernel()
      yield* TestClock.setTime(0)
      const thread = yield* threadFor(kernel)
      const sent = yield* send(kernel, root, {
        target: { kind: 'participant', thread, participant: 'bob' },
        payload: { kind: 'text', text: 'short lived' },
        ttlSeconds: 60,
      })
      yield* TestClock.adjust(61_000)
      const refused = yield* refusalOf(open(kernel, bob, sent.drop.id))
      assert.strictEqual(refused.reason, 'expired')
      assert.include(refused.hint, 'send it again')
      assert.deepStrictEqual((yield* list(kernel, bob)).drops, [])
      assert.deepStrictEqual(yield* rowsIn('drops'), [])
    }).pipe(Effect.provide(dropServices())),
  )

  it.effect('an oversize file is refused with a hint, before an artifact or a row is written', () =>
    Effect.gen(function* () {
      const kernel = yield* dropKernel({ drop: { maxBytes: 1_024 } })
      yield* TestClock.setTime(0)
      const thread = yield* threadFor(kernel)
      const refused = yield* refusalOf(
        send(kernel, root, {
          target: { kind: 'participant', thread, participant: 'bob' },
          payload: { kind: 'file', base64: Base64.encode('x'.repeat(2_048)), name: 'big.bin' },
        }),
      )
      assert.strictEqual(refused.reason, 'too-large')
      assert.include(refused.message, '1024')
      assert.include(refused.hint, 'smaller file')
      assert.deepStrictEqual((yield* kernel.invoke(artifactsList, {})).artifacts, [])
      assert.deepStrictEqual((yield* list(kernel, bob)).drops, [])
    }).pipe(Effect.provide(dropServices({ drop: { maxBytes: 1_024 } }))),
  )

  it.effect('a file drop stores a sanitized artifact and flags a risky type', () =>
    Effect.gen(function* () {
      const kernel = yield* dropKernel()
      yield* TestClock.setTime(0)
      const thread = yield* threadFor(kernel)
      const bytes = 'hello from the build'
      const sent = yield* send(kernel, root, {
        target: { kind: 'participant', thread, participant: 'bob' },
        payload: { kind: 'file', base64: Base64.encode(bytes), name: '../../tmp/launch.sh' },
      })
      assert.deepInclude(sent.drop, { kind: 'file', name: 'launch.sh', risky: true, size: bytes.length })
      const opened = yield* open(kernel, bob, sent.drop.id)
      if (opened.payload.kind !== 'file') return yield* Effect.die('expected a file payload')
      assert.match(opened.payload.artifact, /^sha256:[0-9a-f]{64}$/)
      assert.deepInclude(opened.payload, { name: 'launch.sh', risky: true, size: bytes.length })
      assert.match(opened.payload.mediaType, /^text\//, 'the declared type never wins: the bytes are sniffed')
    }).pipe(Effect.provide(dropServices())),
  )

  it.effect('targets lists the people of the thread and says who can take a secret', () =>
    Effect.gen(function* () {
      const kernel = yield* dropKernel()
      yield* TestClock.setTime(0)
      const thread = yield* threadFor(kernel)
      const before = yield* targets(kernel, root, thread)
      assert.deepStrictEqual(
        before.targets.map(candidate => [candidate.target.kind === 'participant' ? candidate.target.participant : 'device', candidate.secretCapable]),
        [['bob', false]],
      )
      yield* registerKey(kernel, bob, yield* publicKeyOf(yield* keyPair))
      const after = yield* targets(kernel, root, thread)
      assert.isTrue(after.targets[0]?.secretCapable, 'a registered key makes the target secret-capable')
    }).pipe(Effect.provide(dropServices())),
  )

  it.effect('a person of another installation watching the thread is offered once, by their did and their name', () =>
    Effect.gen(function* () {
      // PR #82 review 2, point 3 (M79): presence names another installation's person `["<installation>","<id>"]`.
      const gusDid = 'did:key:z6MkpTHR8VNsBxYAAWHut2Geadd9jSwuBV8xRoAnwWsdvktH'
      const peerKey = (id: string) => JSON.stringify(['did:key:z6MkInstallationOfGus', id])
      const kernel = yield* dropKernel({
        extra: [
          watching([
            { participant: peerKey(gusDid), kind: 'peer' },
            { participant: peerKey('alice'), kind: 'peer' },
          ]),
        ],
      })
      yield* TestClock.setTime(0)
      yield* kernel.invoke(participantsSet, { name: 'Gus Peer' }).pipe(withInvocation(as(gusDid)))
      const thread = yield* createThread(kernel)
      yield* shareThread(kernel, root, thread.id, gusDid, ['read'])
      const listed = yield* targets(kernel, root, thread.id)
      assert.deepStrictEqual(
        listed.targets.map(candidate => [candidate.target.kind === 'participant' ? candidate.target.participant : 'other', candidate.label]),
        [[gusDid, 'Gus Peer']],
        'never his presence key, nor another installation’s alice, who names nobody here',
      )
    }).pipe(Effect.provide(dropServices())),
  )
})
