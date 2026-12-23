import { assert, it } from '@effect/vitest'
import { messagesSend, threadsCreate } from '@notrecode/threads/contracts'
import { Effect } from 'effect'
import { capabilitiesAccept, capabilitiesGrant, capabilitiesRevoke, sharesAudit } from '../src/contracts.ts'
import { nodeFederationLayer } from '../src/platform.ts'
import { ResourceIds } from '../src/resources.ts'
import { invocationOf, startPair, text, watchMessages } from './harness.ts'

it.live('revoking an open watch denies the next event', () =>
  Effect.gen(function* () {
    const { a, b } = yield* startPair
    const bob = yield* b.participant('bob')
    const thread = yield* a.kernel.invoke(threadsCreate, { title: 'watch grant' })
    const resource = ResourceIds.of({ owner: a.did, thread: thread.id })
    const invitation = yield* a.kernel.invoke(capabilitiesGrant, { resource, grantee: bob.id, operations: ['messages.watch'], ttlMs: 60_000 })
    yield* b.kernel.invoke(capabilitiesAccept, invitation)
    const watch = yield* watchMessages(b, resource, invocationOf(bob))
    yield* watch.take
    yield* a.kernel.invoke(messagesSend, { thread: resource, parts: [text('allowed one')] })
    yield* watch.take
    yield* a.kernel.invoke(messagesSend, { thread: resource, parts: [text('allowed two')] })
    yield* watch.take
    const audit = yield* a.kernel.invoke(sharesAudit, { resource })
    assert.strictEqual(audit.filter(entry => entry.operation === 'messages.watch' && entry.outcome === 'allowed').length, 1)
    yield* a.kernel.invoke(capabilitiesRevoke, { resource, capabilityId: invitation.capability.capability.id, confirm: true })
    yield* a.kernel.invoke(messagesSend, { thread: resource, parts: [text('after revoke')] })
    const result = yield* Effect.result(watch.take)
    assert.strictEqual(result._tag, 'Failure')
    if (result._tag === 'Failure') assert.strictEqual(result.failure._tag, 'OperationDenied')
  }).pipe(Effect.scoped, Effect.provide(nodeFederationLayer)),
)

it.live('an idle watch closes when its grant expires', () =>
  Effect.gen(function* () {
    const { a, b } = yield* startPair
    const bob = yield* b.participant('bob')
    const thread = yield* a.kernel.invoke(threadsCreate, { title: 'expiring watch' })
    const resource = ResourceIds.of({ owner: a.did, thread: thread.id })
    const invitation = yield* a.kernel.invoke(capabilitiesGrant, { resource, grantee: bob.id, operations: ['messages.watch'], ttlMs: 2000 })
    yield* b.kernel.invoke(capabilitiesAccept, invitation)
    const watch = yield* watchMessages(b, resource, invocationOf(bob))
    yield* watch.take
    const result = yield* Effect.result(watch.take.pipe(Effect.timeout('6 seconds')))
    assert.strictEqual(result._tag, 'Failure')
    if (result._tag === 'Failure') assert.strictEqual(result.failure._tag, 'OperationDenied')
  }).pipe(Effect.scoped, Effect.provide(nodeFederationLayer)),
)
