import { assert, describe, it } from '@effect/vitest'
import { DropCryptoLayer, DropFailure, dropAccept, dropAudit, dropDecline, dropKeysRegister, dropOpen, dropRevoke, dropSend, seal } from '@notrecode/drop'
import { CallerGrant, type Invocation, withInvocation } from '@notrecode/kernel/invocation'
import { type KernelShape } from '@notrecode/kernel/kernel-service'
import { Effect } from 'effect'
import { KeyAgreement } from 'effect/crypto'
import { Base64Url } from 'effect/encoding'
import { TestClock } from 'effect/testing'
import { alice, as, bob, carol, claude, createThread, dave, dropKernel, dropServices, root, rowsIn, setupMembers, shareThread } from './harness.ts'

const keyPair = Effect.gen(function* () {
  const agreement = yield* KeyAgreement.KeyAgreement
  return yield* agreement.generateKeyPair(KeyAgreement.x25519)
}).pipe(Effect.provide(DropCryptoLayer))

const publicKeyOf = (pair: KeyAgreement.KeyPair<KeyAgreement.X25519>) => KeyAgreement.toBytes(pair.publicKey).pipe(Effect.map(Base64Url.encode))

const send = (kernel: KernelShape, who: Invocation, input: typeof dropSend.input.Type) => kernel.invoke(dropSend, input).pipe(withInvocation(who))
const open = (kernel: KernelShape, who: Invocation, id: string) => kernel.invoke(dropOpen, { id }).pipe(withInvocation(who))
const registerKey = (kernel: KernelShape, who: Invocation, key: string) => kernel.invoke(dropKeysRegister, { key }).pipe(withInvocation(who))

const typedFailure = <A>(effect: Effect.Effect<A, unknown>) =>
  Effect.gen(function* () {
    const result = yield* Effect.exit(effect)
    if (result._tag === 'Success') return yield* Effect.die('expected the call to be refused')
    const failure = result.cause.reasons.find(reason => reason._tag === 'Fail')
    if (failure === undefined || failure._tag !== 'Fail') return yield* Effect.die('expected a typed refusal')

    // SAFETY: the kernel only fails this call with its declared DropFailure, which the reason assertions below read.
    return failure.error as DropFailure
  })

/** The kernel refusal an `admit` guard produces, with the reason the user sees. */
const deniedBy = <A>(effect: Effect.Effect<A, unknown>) =>
  Effect.gen(function* () {
    const result = yield* Effect.exit(effect)
    if (result._tag === 'Success') return yield* Effect.die('expected the call to be denied')
    const failure = result.cause.reasons.find(reason => reason._tag === 'Fail')
    if (failure === undefined || failure._tag !== 'Fail') return yield* Effect.die('expected a typed denial')

    // SAFETY: an admit denial reaches the caller as the kernel's OperationDenied, whose tag and reason are checked next.
    const error = failure.error as { readonly _tag: string; readonly reason?: string }
    assert.strictEqual(error._tag, 'OperationDenied')
    return error.reason ?? ''
  })

const sharedThread = (kernel: KernelShape, withParticipant: string, rights: ReadonlyArray<'read' | 'queue'>) =>
  Effect.gen(function* () {
    yield* setupMembers(kernel)
    const thread = yield* createThread(kernel)
    yield* shareThread(kernel, root, thread.id, withParticipant, rights)

    return thread.id
  })

const sealedFor = (options: { recipientKey: string; recipient: string; expiresAt: number; plaintext: string }) =>
  seal({
    recipientKey: options.recipientKey,
    header: { v: 1, dropId: 'drp_0123456789abcdef', recipient: options.recipient, kind: 'secret', expiresAt: options.expiresAt },
    plaintext: new TextEncoder().encode(options.plaintext),
  }).pipe(Effect.provide(DropCryptoLayer))

describe('drop authorization', () => {
  it.effect('an invited guest cannot send to a peer or to a thread without its queue grant, even without an organization', () =>
    Effect.gen(function* () {
      const kernel = yield* dropKernel()
      const guest = as('guest:inv_demo:1')
      const thread = yield* createThread(kernel)
      const payload = { kind: 'text', text: 'hello' } as const
      const peer = yield* typedFailure(send(kernel, guest, { target: { kind: 'peer', installation: 'did:key:zPeer' }, payload }))
      assert.strictEqual(peer.reason, 'forbidden')
      const target = { kind: 'participant', thread: thread.id, participant: 'root' } as const
      assert.strictEqual((yield* typedFailure(send(kernel, guest, { target, payload }))).reason, 'forbidden')
      yield* shareThread(kernel, root, thread.id, 'guest:inv_demo:*')
      assert.strictEqual((yield* send(kernel, guest, { target, payload })).drop.to, 'root')
    }).pipe(Effect.provide(dropServices())),
  )

  it.effect('a remote non-owner cannot send an installation secret by alias or import one through a tool grant', () =>
    Effect.gen(function* () {
      const kernel = yield* dropKernel()
      const thread = yield* sharedThread(kernel, 'bob', ['read', 'queue'])
      const target = { kind: 'participant', thread, participant: 'bob' } as const
      const attempt = send(kernel, bob, { target, payload: { kind: 'secret', ref: 'secret:BUILD_KEY' }, approveSecret: true })
      const refused = yield* typedFailure(attempt.pipe(Effect.provideService(CallerGrant, new Set(['drop.send']))))
      assert.strictEqual(refused.reason, 'forbidden')
      const accept = kernel.invoke(dropAccept, { id: 'drp_0123456789abcdef', confirm: true }).pipe(withInvocation(bob))
      const importRefused = yield* typedFailure(accept.pipe(Effect.provideService(CallerGrant, new Set(['drop.accept']))))
      assert.strictEqual(importRefused.reason, 'forbidden')
    }).pipe(Effect.provide(dropServices())),
  )

  it.effect('a member with only the read right cannot drop into the thread', () =>
    Effect.gen(function* () {
      const kernel = yield* dropKernel()
      yield* TestClock.setTime(0)
      const thread = yield* sharedThread(kernel, 'bob', ['read'])
      const refused = yield* typedFailure(
        send(kernel, bob, { target: { kind: 'participant', thread, participant: 'root' }, payload: { kind: 'text', text: 'hi' } }),
      )
      assert.strictEqual(refused.reason, 'forbidden')
      assert.include(refused.message, 'queue right')
      assert.include(refused.hint, 'threads share')
    }).pipe(Effect.provide(dropServices())),
  )

  it.effect('a participant who cannot read the thread cannot be targeted, and nothing is stored', () =>
    Effect.gen(function* () {
      const kernel = yield* dropKernel()
      yield* TestClock.setTime(0)
      const thread = yield* sharedThread(kernel, 'bob', ['read', 'queue'])
      const carolRefused = yield* typedFailure(
        send(kernel, carol, { target: { kind: 'participant', thread, participant: 'bob' }, payload: { kind: 'text', text: 'hi' } }),
      )
      assert.strictEqual(carolRefused.reason, 'forbidden')
      const aliceRefused = yield* typedFailure(
        send(kernel, alice, { target: { kind: 'participant', thread, participant: 'bob' }, payload: { kind: 'text', text: 'hi' } }),
      )
      assert.strictEqual(aliceRefused.reason, 'forbidden')
      // bob can read the thread but not root: an unauthorized recipient is refused even when the caller may queue.
      const secondThread = yield* createThread(kernel)
      yield* shareThread(kernel, root, secondThread.id, 'bob', ['read', 'queue'])
      const threadSharedWithBob = secondThread.id
      const recipientRefused = yield* typedFailure(
        send(kernel, bob, {
          target: { kind: 'participant', thread: threadSharedWithBob, participant: dave.participant.id },
          payload: { kind: 'text', text: 'hi' },
        }),
      )
      assert.strictEqual(recipientRefused.reason, 'forbidden')
      assert.include(recipientRefused.message, 'cannot read thread')
      assert.deepStrictEqual(yield* rowsIn('drops'), [])
    }).pipe(Effect.provide(dropServices())),
  )

  it.effect('a non-recipient cannot open a drop, and the sender cannot accept it', () =>
    Effect.gen(function* () {
      const kernel = yield* dropKernel()
      yield* TestClock.setTime(0)
      const thread = yield* sharedThread(kernel, 'bob', ['read'])
      const sent = yield* send(kernel, root, { target: { kind: 'participant', thread, participant: 'bob' }, payload: { kind: 'text', text: 'secret plan' } })
      assert.strictEqual((yield* typedFailure(open(kernel, carol, sent.drop.id))).reason, 'forbidden')
      assert.strictEqual((yield* typedFailure(kernel.invoke(dropAccept, { id: sent.drop.id, confirm: true }).pipe(withInvocation(root)))).reason, 'forbidden')
    }).pipe(Effect.provide(dropServices())),
  )

  it.effect('an agent is refused on a secret, with agent-refused, while a text drop stays open to it', () =>
    Effect.gen(function* () {
      const kernel = yield* dropKernel()
      yield* TestClock.setTime(1_000)
      const thread = yield* sharedThread(kernel, 'claude', ['read', 'queue'])
      const pair = yield* keyPair
      yield* registerKey(kernel, claude, yield* publicKeyOf(pair))
      const envelope = yield* sealedFor({ recipientKey: yield* publicKeyOf(pair), recipient: 'claude', expiresAt: 61_000, plaintext: 'agent-must-not-read' })
      const secret = yield* send(kernel, root, {
        target: { kind: 'participant', thread, participant: 'claude' },
        payload: { kind: 'secret', envelope },
        id: 'drp_0123456789abcdef',
        expiresAt: 61_000,
      })
      const reason = yield* deniedBy(open(kernel, claude, secret.drop.id))
      assert.include(reason, 'agent-refused')
      assert.include(reason, 'drop.agentSecrets')

      const textDrop = yield* send(kernel, root, {
        target: { kind: 'participant', thread, participant: 'claude' },
        payload: { kind: 'text', text: 'for the agent' },
      })
      const opened = yield* open(kernel, claude, textDrop.drop.id)
      assert.deepStrictEqual(opened.payload, { kind: 'text', text: 'for the agent' })
    }).pipe(Effect.provide(dropServices())),
  )

  it.effect('an agent cannot drop to a bare peer installation, nor send a stored secret without approval', () =>
    Effect.gen(function* () {
      const kernel = yield* dropKernel()
      yield* TestClock.setTime(0)
      const thread = yield* sharedThread(kernel, 'claude', ['read', 'queue'])
      const peer = yield* typedFailure(send(kernel, claude, { target: { kind: 'peer', installation: 'did:key:zPeer' }, payload: { kind: 'text', text: 'hi' } }))
      assert.strictEqual(peer.reason, 'forbidden')
      assert.include(peer.message, 'agent')

      const secret = yield* typedFailure(
        send(kernel, claude, { target: { kind: 'participant', thread, participant: 'root' }, payload: { kind: 'secret', ref: 'secret:BUILD_KEY' } }),
      )
      assert.strictEqual(secret.reason, 'forbidden')
      assert.include(secret.hint, 'approveSecret')
    }).pipe(Effect.provide(dropServices())),
  )

  it.effect('a device target without the relay plugin is not-found, with the pairing hint', () =>
    Effect.gen(function* () {
      const kernel = yield* dropKernel()
      yield* TestClock.setTime(0)
      yield* setupMembers(kernel)
      const refused = yield* typedFailure(send(kernel, root, { target: { kind: 'device', deviceId: 'dev-1' }, payload: { kind: 'text', text: 'to my phone' } }))
      assert.strictEqual(refused.reason, 'not-found')
      assert.include(refused.hint, 'notre pair')
    }).pipe(Effect.provide(dropServices())),
  )

  it.effect('only the installation owner may read the audit trail, and it never names the payload', () =>
    Effect.gen(function* () {
      const kernel = yield* dropKernel()
      yield* TestClock.setTime(0)
      const thread = yield* sharedThread(kernel, 'bob', ['read'])
      const sent = yield* send(kernel, root, { target: { kind: 'participant', thread, participant: 'bob' }, payload: { kind: 'text', text: 'audit me' } })
      const refused = yield* typedFailure(kernel.invoke(dropAudit, {}).pipe(withInvocation(alice)))
      assert.strictEqual(refused.reason, 'forbidden')
      const allowed = yield* kernel.invoke(dropAudit, { drop: sent.drop.id }).pipe(withInvocation(root))
      assert.deepStrictEqual(
        allowed.events.map(event => event.event),
        ['delivered', 'sent'],
      )
      assert.notInclude(JSON.stringify(allowed), 'audit me')
    }).pipe(Effect.provide(dropServices())),
  )

  it.effect('the recipient can decline and the sender can revoke, and neither leaves a readable payload', () =>
    Effect.gen(function* () {
      const kernel = yield* dropKernel()
      yield* TestClock.setTime(0)
      const thread = yield* sharedThread(kernel, 'bob', ['read'])
      const first = yield* send(kernel, root, { target: { kind: 'participant', thread, participant: 'bob' }, payload: { kind: 'text', text: 'decline me' } })
      const declined = yield* kernel.invoke(dropDecline, { id: first.drop.id, confirm: true }).pipe(withInvocation(bob))
      assert.strictEqual(declined.drop.status, 'declined')
      assert.strictEqual((yield* typedFailure(open(kernel, bob, first.drop.id))).reason, 'not-found')
      assert.strictEqual(
        (yield* typedFailure(kernel.invoke(dropDecline, { id: first.drop.id, confirm: true }).pipe(withInvocation(carol)))).reason,
        'forbidden',
      )

      const second = yield* send(kernel, root, { target: { kind: 'participant', thread, participant: 'bob' }, payload: { kind: 'text', text: 'revoke me' } })
      assert.strictEqual((yield* typedFailure(kernel.invoke(dropRevoke, { id: second.drop.id, confirm: true }).pipe(withInvocation(bob)))).reason, 'forbidden')
      const revoked = yield* kernel.invoke(dropRevoke, { id: second.drop.id, confirm: true }).pipe(withInvocation(root))
      assert.strictEqual(revoked.drop.status, 'revoked')
      assert.strictEqual((yield* typedFailure(open(kernel, bob, second.drop.id))).reason, 'not-found')
      assert.notInclude(JSON.stringify(yield* rowsIn('drops')), 'revoke me')
      assert.notInclude(JSON.stringify(yield* rowsIn('drops')), 'decline me')
    }).pipe(Effect.provide(dropServices())),
  )

  it.effect('a participant id that is not the caller is never taken from input', () =>
    Effect.gen(function* () {
      const kernel = yield* dropKernel()
      yield* TestClock.setTime(0)
      const thread = yield* sharedThread(kernel, 'bob', ['read'])
      const sent = yield* send(kernel, root, { target: { kind: 'participant', thread, participant: 'bob' }, payload: { kind: 'text', text: 'mine' } })
      // `drop.open` has no participant field: a caller cannot name bob to read bob's drop.
      const asAlice = yield* typedFailure(open(kernel, as('alice'), sent.drop.id))
      assert.strictEqual(asAlice.reason, 'forbidden')
    }).pipe(Effect.provide(dropServices())),
  )
})
