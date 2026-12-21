import { assert, describe, it } from '@effect/vitest'
import { withInvocation } from '@notrecode/kernel/invocation'
import { messagesList, messagesSend, threadsCreate } from '@notrecode/threads/contracts'
import { timelineItems } from '@notrecode/threads/timeline'
import { Effect } from 'effect'
import { Invitation, capabilitiesAccept, capabilitiesGrant } from '../src/contracts.ts'
import { nodeFederationLayer } from '../src/platform.ts'
import { ResourceIds } from '../src/resources.ts'
import { startAgentInstallation } from './agent-installation.ts'
import { as, invocationOf, overTheWire, text, watchMessages } from './harness.ts'

/**
 * Multiplayer M54: with three installations, bob on B and carol on C both co-edit a thread A hosts. Each writes under
 * the peer key their own installation keeps for them, a did, so B's page could not tell carol's message from its own
 * copy and its "Sending…" bubble settled on her words. The send's correlation id is the page's own: it rides the
 * forwarded `messages.send` to A, A stamps it on its copy, and B reads it back, so the bubble settles on bob's copy only.
 */

const coEditing = ['messages.list', 'messages.watch', 'messages.send'] as const

describe("federation: a page's send in a thread a third installation hosts settles on its own copy (multiplayer M54)", () => {
  it.live(
    "carol's message on C does not settle bob's bubble on B; bob's copy, carrying his send's correlation id, does",
    () =>
      Effect.gen(function* () {
        const a = yield* startAgentInstallation({ name: 'a', turns: [] })
        const b = yield* startAgentInstallation({ name: 'b', turns: [] })
        const c = yield* startAgentInstallation({ name: 'c', turns: [] })
        const alice = yield* a.participant('alice')
        const bob = yield* b.participant('bob')
        const carol = yield* c.participant('carol')
        const thread = yield* a.kernel.invoke(threadsCreate, { title: 'three installations' }).pipe(as(alice))
        const resource = ResourceIds.of({ owner: a.did, thread: thread.id })
        for (const [installation, grantee] of [
          [b, bob],
          [c, carol],
        ] as const) {
          const invitation = yield* a.kernel
            .invoke(capabilitiesGrant, { resource, grantee: grantee.id, operations: [...coEditing], ttlMs: 3_600_000 })
            .pipe(as(alice))
          yield* installation.kernel.invoke(capabilitiesAccept, overTheWire(Invitation, invitation))
        }
        yield* a.kernel.invoke(messagesSend, { thread: thread.id, parts: [text('Retries?')] }).pipe(as(alice))
        const seen = (page: { readonly participant: typeof bob; readonly installation: typeof b }) =>
          page.installation.kernel.invoke(messagesList, { thread: resource }).pipe(as(page.participant))
        const before = yield* seen({ participant: bob, installation: b })
        const after = before.messages.at(-1)?.seq ?? 0
        // B's page follows the thread live: what it draws arrives through this watch, not only a read.
        const watch = yield* watchMessages(b, resource, invocationOf(bob, 'watch'), after)

        // Each page names its send as the composer does: the web client's own id, carried as the invocation's.
        const bobsSend = 'send:bob-tab:1'
        const sending = { after, text: 'Ask the scout', files: [], underPeerKey: true, key: bobsSend }
        const pendingOf = (messages: typeof before.messages) =>
          timelineItems({
            messages,
            live: { runId: '', step: 0, text: '', calls: [] },
            toolStatus: {},
            me: 'bob',
            defaultAuthor: 'agent:default',
            busy: true,
            sending,
          }).flatMap(item => (item._tag === 'User' ? [`${item.text}:${item.pending === true}`] : []))

        yield* c.kernel
          .invoke(messagesSend, { thread: resource, parts: [text('Mine first')] })
          .pipe(withInvocation({ participant: carol, scope: {}, correlationId: 'send:carol-tab:1' }))
        const withCarols = yield* seen({ participant: bob, installation: b })
        const carols = withCarols.messages.at(-1)
        assert.strictEqual(carols?.author.kind, 'human')
        assert.isTrue(carols?.author.id.startsWith('did:'), "on B, carol's message reads under a did, as bob's own will")
        assert.strictEqual(carols?.correlationId, 'send:carol-tab:1', "A keeps the correlation id of carol's send")
        assert.deepStrictEqual(
          pendingOf(withCarols.messages),
          ['Retries?:false', 'Mine first:false', 'Ask the scout:true'],
          "carol's words do not settle bob's bubble",
        )

        yield* b.kernel
          .invoke(messagesSend, { thread: resource, parts: [text('Ask the scout')] })
          .pipe(withInvocation({ participant: bob, scope: {}, correlationId: bobsSend }))
        const withBobs = yield* seen({ participant: bob, installation: b })
        const bobs = withBobs.messages.at(-1)
        assert.isTrue(bobs?.author.id.startsWith('did:'))
        assert.notStrictEqual(bobs?.author.id, carols?.author.id)
        assert.strictEqual(bobs?.correlationId, bobsSend, "bob's copy comes back to B with his send's correlation id")
        assert.deepStrictEqual(pendingOf(withBobs.messages), ['Retries?:false', 'Mine first:false', 'Ask the scout:false'])

        const followed: Array<string> = []
        while (followed.length < 2) {
          const event = yield* watch.take
          for (const message of event._tag === 'Snapshot' ? event.messages : [event.message]) followed.push(message.correlationId)
        }
        assert.deepStrictEqual(followed, ['send:carol-tab:1', bobsSend], "the live copies carry each send's correlation id too")
      }).pipe(Effect.scoped, Effect.provide(nodeFederationLayer)),
    60_000,
  )
})
