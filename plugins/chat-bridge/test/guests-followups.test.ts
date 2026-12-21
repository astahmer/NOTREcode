import { assert, describe, it } from '@effect/vitest'
import { contribute, Verdict } from '@notrecode/kernel/contribution'
import { withInvocation } from '@notrecode/kernel/invocation'
import type { KernelShape } from '@notrecode/kernel/kernel-service'
import { defineOperation } from '@notrecode/kernel/operation'
import { definePlugin } from '@notrecode/kernel/plugin'
import { messagesSend, threadsCreate } from '@notrecode/threads/contracts'
import { Effect, Schema } from 'effect'
import { chatBridgeBind, chatBridgeGuests, chatBridgeLinksPlan, chatBridgeLinksVerdict, chatBridgeThread } from '../src/index.ts'
import { messagesOf, type Recording, serving, session, textOf } from './harness.ts'

/**
 * Multiplayer M50: the follow-ups to Discord guests (M45, D116). A guest reads as their Discord name, never their raw
 * id; narrowing the thread's setting narrows the guests already in; a revoked guest is told once per period, not on
 * every post; the links tools are decided by the members guard like any other work on the thread; and the thread state
 * says whether this caller may flip the switch, so a card offers it only to who may share.
 */
const timeout = 25_000
const owner = 'discord-owner'
const stranger = '998877665544'
const guest = `bridge:discord:${stranger}`

const say = (chat: Recording, input: { readonly id: string; readonly author: string; readonly name?: string; readonly text: string }) =>
  chat.say({ id: input.id, place: 'place-1', guild: 'guild-1', authorId: input.author, authorName: input.name ?? input.author, text: input.text })

const Grants = Schema.Struct({ grants: Schema.Array(Schema.Struct({ participant: Schema.String, rights: Schema.Array(Schema.String) })) })
const grantsOf = (kernel: KernelShape, thread: string) =>
  Effect.map(kernel.invokeEncoded('threads.access', { thread }), Schema.decodeUnknownSync(Grants)).pipe(
    Effect.map(access => access.grants.map(grant => [grant.participant, [...grant.rights]] as const)),
  )

const Comments = Schema.Struct({ comments: Schema.Array(Schema.Struct({ text: Schema.String, author: Schema.Struct({ id: Schema.String }) })) })
const commentsOf = (kernel: KernelShape, thread: string) =>
  Effect.map(kernel.invokeEncoded('comments.list', { thread }), Schema.decodeUnknownSync(Comments)).pipe(Effect.map(list => list.comments))

const Profile = Schema.Struct({ name: Schema.String })
const nameOf = (kernel: KernelShape, participant: string) =>
  Effect.map(kernel.invokeEncoded('participants.get', { participant }), each => Schema.decodeUnknownSync(Profile)(each).name)

/** Retries until `check` holds: a guest's post lands through the listener's fiber, after `say` returned. */
const eventually = <A, E, R>(effect: Effect.Effect<A, E, R>, check: (value: A) => boolean) =>
  effect.pipe(Effect.filterOrFail(check), Effect.retry({ times: 80 }), Effect.delay('50 millis'), Effect.timeout('6 seconds'))

const bound = Effect.fnUntraced(function* (kernel: KernelShape, chat: Recording) {
  const thread = yield* kernel.invoke(threadsCreate, { title: 'Discord guests' })
  yield* kernel.invoke(chatBridgeBind, { thread: thread.id })
  yield* chat.nextPost

  return thread.id
})

/**
 * `participants.setFor` failing while `failing.on`: the participants plugin is not a dependency of the bridge, so the
 * guard names its operation by id, loosely typed, as the bridge itself calls it.
 */
const flakyNames = (failing: { on: boolean }) =>
  definePlugin({
    id: 'flaky-names',
    version: '1',
    setup: Effect.succeed([
      contribute(defineOperation({ id: 'participants.setFor', kind: 'mutation', input: Schema.Unknown, output: Schema.Unknown })).admit({
        name: 'flaky',
        guard: () => Effect.succeed(failing.on ? Verdict.deny('participants is briefly unavailable') : Verdict.allow),
      }),
    ]),
  })

const as = (id: string) => withInvocation({ participant: { id, kind: 'human' }, scope: {}, correlationId: id })

describe('Discord guests, the M50 follow-ups', () => {
  it.live(
    'a guest reads as their Discord display name, and a new display name follows them; the raw id is never their name',
    () =>
      session({ sharing: true }, ({ kernel, chat }) =>
        Effect.gen(function* () {
          const thread = yield* bound(kernel, chat)
          yield* serving(kernel)
          assert.strictEqual(yield* nameOf(kernel, guest), 'Discord guest', 'before the bridge knows them, no raw id either')
          yield* kernel.invoke(chatBridgeGuests, { thread, rights: 'queue' })
          yield* say(chat, { id: 'm1', author: stranger, name: 'Ada Lovelace', text: 'hello' })
          yield* chat.nextPost
          assert.strictEqual(yield* nameOf(kernel, guest), 'Ada Lovelace')
          const asked = (yield* messagesOf(kernel, thread)).find(message => textOf(message).includes('hello'))
          assert.strictEqual(asked?.author.id, guest)
          yield* say(chat, { id: 'm2', author: stranger, name: 'Ada L.', text: 'again' })
          yield* chat.nextPost
          assert.strictEqual(yield* nameOf(kernel, guest), 'Ada L.', 'a renamed Discord account is renamed here')
        }),
      ),
    timeout,
  )

  it.live(
    'a display name that could not be stored is tried again on the guest’s next post',
    () => {
      const failing = { on: true }
      return session({ sharing: true, plugins: [flakyNames(failing)] }, ({ kernel, chat }) =>
        Effect.gen(function* () {
          const thread = yield* bound(kernel, chat)
          yield* serving(kernel)
          yield* kernel.invoke(chatBridgeGuests, { thread, rights: 'queue' })
          yield* say(chat, { id: 'm1', author: stranger, name: 'Ada Lovelace', text: 'hello' })
          yield* chat.nextPost
          assert.strictEqual(yield* nameOf(kernel, guest), 'Discord guest', 'the first try failed')
          failing.on = false
          yield* say(chat, { id: 'm2', author: stranger, name: 'Ada Lovelace', text: 'again' })
          yield* chat.nextPost
          assert.strictEqual(yield* nameOf(kernel, guest), 'Ada Lovelace', 'the same name, stored this time')
        }),
      )
    },
    timeout,
  )

  it.live(
    'under an organization, the guests of a thread a member created read as their Discord names',
    () =>
      session({ sharing: true }, ({ kernel, chat }) =>
        Effect.gen(function* () {
          yield* kernel.invokeEncoded('orgs.create', { id: 'acme' }).pipe(as('local'))
          yield* kernel.invokeEncoded('members.add', { org: 'acme', participant: 'sam', role: 'member' }).pipe(as('local'))
          const thread = (yield* kernel.invoke(threadsCreate, { title: 'Sam asks Discord' }).pipe(as('sam'))).id
          yield* kernel.invoke(chatBridgeBind, { thread }).pipe(as('local'))
          yield* chat.nextPost
          yield* serving(kernel)
          assert.isTrue((yield* kernel.invoke(chatBridgeThread, { thread }).pipe(as('sam'))).guestsSwitch, 'the creator holds the switch')
          yield* kernel.invoke(chatBridgeGuests, { thread, rights: 'queue' }).pipe(as('sam'))
          yield* say(chat, { id: 'm1', author: stranger, name: 'Ada Lovelace', text: 'hello' })
          yield* chat.nextPost
          assert.strictEqual(yield* nameOf(kernel, guest).pipe(as('local')), 'Ada Lovelace')
        }),
      ),
    timeout,
  )

  it.live(
    'moving the setting from queue to comment demotes a guest already admitted with queue: their next post is a comment',
    () =>
      session({ sharing: true }, ({ kernel, chat }) =>
        Effect.gen(function* () {
          const thread = yield* bound(kernel, chat)
          yield* serving(kernel)
          yield* kernel.invoke(chatBridgeGuests, { thread, rights: 'queue' })
          yield* say(chat, { id: 'm1', author: stranger, text: 'first, queued' })
          yield* chat.nextPost
          assert.deepStrictEqual(yield* grantsOf(kernel, thread), [[guest, ['read', 'queue']]])
          yield* kernel.invoke(chatBridgeGuests, { thread, rights: 'comment' })
          assert.deepStrictEqual(yield* grantsOf(kernel, thread), [[guest, ['read', 'comment']]], 'the share itself narrowed')
          const before = (yield* messagesOf(kernel, thread)).length
          yield* say(chat, { id: 'm2', author: stranger, text: 'second, a comment now' })
          const comments = yield* eventually(commentsOf(kernel, thread), list => list.length > 0)
          assert.deepStrictEqual(
            comments.map(comment => [comment.author.id, comment.text]),
            [[guest, 'second, a comment now']],
          )
          assert.lengthOf(yield* messagesOf(kernel, thread), before, 'nothing more was queued for the agent')
        }),
      ),
    timeout,
  )

  it.live(
    'moving the setting back to queue lets a demoted guest queue again: their next post reaches the agent and their share widens',
    () =>
      session({ sharing: true }, ({ kernel, chat }) =>
        Effect.gen(function* () {
          const thread = yield* bound(kernel, chat)
          yield* serving(kernel)
          yield* kernel.invoke(chatBridgeGuests, { thread, rights: 'queue' })
          yield* say(chat, { id: 'm1', author: stranger, text: 'first, queued' })
          yield* chat.nextPost
          yield* kernel.invoke(chatBridgeGuests, { thread, rights: 'comment' })
          yield* say(chat, { id: 'm2', author: stranger, text: 'second, a comment' })
          yield* eventually(commentsOf(kernel, thread), list => list.length > 0)
          yield* kernel.invoke(chatBridgeGuests, { thread, rights: 'queue' })
          yield* say(chat, { id: 'm3', author: stranger, text: 'third, queued again' })
          yield* chat.nextPost
          const asked = (yield* messagesOf(kernel, thread)).find(message => textOf(message).includes('third, queued again'))
          assert.strictEqual(asked?.author.id, guest, 'the post reached the agent as the guest')
          assert.lengthOf(yield* commentsOf(kernel, thread), 1, 'not another comment')
          assert.deepStrictEqual(yield* grantsOf(kernel, thread), [[guest, ['read', 'queue']]], 'the share widened with the setting')
        }),
      ),
    timeout,
  )

  it.live(
    'moving the setting back to queue never mints a share the owner revoked from a demoted guest',
    () =>
      session({ sharing: true }, ({ kernel, chat }) =>
        Effect.gen(function* () {
          const thread = yield* bound(kernel, chat)
          yield* serving(kernel)
          yield* say(chat, { id: 'm0', author: owner, text: 'owner asks' })
          yield* chat.nextPost
          yield* kernel.invoke(chatBridgeGuests, { thread, rights: 'comment' })
          yield* say(chat, { id: 'm1', author: stranger, text: 'first, a comment' })
          yield* eventually(commentsOf(kernel, thread), list => list.length > 0)
          yield* kernel.invokeEncoded('threads.unshare', { thread, with: guest })
          yield* kernel.invoke(chatBridgeGuests, { thread, rights: 'queue' })
          yield* say(chat, { id: 'm2', author: stranger, text: 'second' })
          assert.include((yield* chat.nextPost).text, 'not admitted')
          assert.deepStrictEqual(yield* grantsOf(kernel, thread), [])
        }),
      ),
    timeout,
  )

  it.live(
    'narrowing the setting never mints a share the owner revoked',
    () =>
      session({ sharing: true }, ({ kernel, chat }) =>
        Effect.gen(function* () {
          const thread = yield* bound(kernel, chat)
          yield* serving(kernel)
          yield* kernel.invoke(chatBridgeGuests, { thread, rights: 'queue' })
          yield* say(chat, { id: 'm1', author: stranger, text: 'first' })
          yield* chat.nextPost
          yield* kernel.invokeEncoded('threads.unshare', { thread, with: guest })
          yield* kernel.invoke(chatBridgeGuests, { thread, rights: 'comment' })
          assert.deepStrictEqual(yield* grantsOf(kernel, thread), [])
        }),
      ),
    timeout,
  )

  it.live(
    'a revoked guest reads the refusal once per period, not on every post',
    () =>
      session({ sharing: true }, ({ kernel, chat }) =>
        Effect.gen(function* () {
          const thread = yield* bound(kernel, chat)
          yield* serving(kernel)
          yield* kernel.invoke(chatBridgeGuests, { thread, rights: 'queue' })
          yield* say(chat, { id: 'm1', author: stranger, text: 'first' })
          yield* chat.nextPost
          yield* kernel.invokeEncoded('threads.unshare', { thread, with: guest })
          yield* say(chat, { id: 'm2', author: stranger, text: 'second' })
          assert.include((yield* chat.nextPost).text, 'not admitted')
          yield* say(chat, { id: 'm3', author: stranger, text: 'third' })
          yield* say(chat, { id: 'm4', author: stranger, text: 'fourth' })
          yield* say(chat, { id: 'm5', author: owner, text: 'owner asks' })
          // Posts are handled in order: had the third or fourth been refused aloud, that line would come first.
          assert.include((yield* chat.nextPost).text, 'parser fixed')
          assert.lengthOf(
            chat.posts.filter(post => post.text.includes('not admitted')),
            1,
          )
        }),
      ),
    timeout,
  )

  it.live(
    'a refusal for another reason is told even within the period: the throttle holds one reason, not every refusal',
    () =>
      session({ sharing: true }, ({ kernel, chat }) =>
        Effect.gen(function* () {
          const thread = yield* bound(kernel, chat)
          yield* serving(kernel)
          yield* kernel.invoke(chatBridgeGuests, { thread, rights: 'comment' })
          yield* say(chat, { id: 'm1', author: stranger, text: 'first' })
          assert.include((yield* chat.nextPost).text, 'no message to comment on')
          yield* say(chat, { id: 'm2', author: owner, text: 'owner asks' })
          yield* chat.nextPost
          yield* say(chat, { id: 'm3', author: stranger, text: 'a comment' })
          yield* eventually(commentsOf(kernel, thread), list => list.length > 0)
          yield* kernel.invokeEncoded('threads.unshare', { thread, with: guest })
          yield* say(chat, { id: 'm4', author: stranger, text: 'after the revoke' })
          assert.include((yield* chat.nextPost).text, 'took this thread’s share back', 'the revoke is news to them')
        }),
      ),
    timeout,
  )

  it.live(
    'the thread state says who may flip the guests switch: the sharer and an org admin yes; a viewer, a member on a thread not theirs, and a home with sharing off, no',
    () =>
      Effect.gen(function* () {
        yield* session({ sharing: true }, ({ kernel, chat }) =>
          Effect.gen(function* () {
            const thread = yield* bound(kernel, chat)
            assert.isTrue((yield* kernel.invoke(chatBridgeThread, { thread })).guestsSwitch)
            yield* kernel.invokeEncoded('orgs.create', { id: 'acme' }).pipe(as('local'))
            yield* kernel.invokeEncoded('members.add', { org: 'acme', participant: 'lee', role: 'viewer' }).pipe(as('local'))
            assert.isTrue((yield* kernel.invoke(chatBridgeThread, { thread }).pipe(as('local'))).guestsSwitch)
            assert.isFalse((yield* kernel.invoke(chatBridgeThread, { thread }).pipe(as('lee'))).guestsSwitch)
            // A member's role renames and archives (so `manage` is among their rights) but shares only threads they
            // created: `chatBridge.guests` refuses them here, so the switch must not show for them either.
            yield* kernel.invokeEncoded('members.add', { org: 'acme', participant: 'sam', role: 'member' }).pipe(as('local'))
            assert.isFalse((yield* kernel.invoke(chatBridgeThread, { thread }).pipe(as('sam'))).guestsSwitch, 'a member on a thread not theirs')
            const flipped = yield* kernel.invoke(chatBridgeGuests, { thread, rights: 'comment' }).pipe(as('sam'), Effect.exit)
            assert.isTrue(flipped._tag === 'Failure', 'and the operation the switch calls refuses them')
            yield* kernel.invokeEncoded('members.add', { org: 'acme', participant: 'ana', role: 'admin' }).pipe(as('local'))
            assert.isTrue((yield* kernel.invoke(chatBridgeThread, { thread }).pipe(as('ana'))).guestsSwitch, 'an org admin may')
          }),
        )
        yield* session({}, ({ kernel, chat }) =>
          Effect.gen(function* () {
            const thread = yield* bound(kernel, chat)
            assert.isFalse((yield* kernel.invoke(chatBridgeThread, { thread })).guestsSwitch, 'nothing would confine a guest')
          }),
        )
      }),
    timeout,
  )

  it.live(
    'with no organization, only the installation owner flips the guests switch: a sharee holding a token sees none and is refused (D126)',
    () =>
      session({ sharing: true }, ({ kernel, chat }) =>
        Effect.gen(function* () {
          const thread = yield* bound(kernel, chat)
          // lee reaches the server with her own token and was shared the thread; nobody made an organization yet, so the
          // members guard lets every person through and only the owner rule below holds the switch.
          yield* kernel.invokeEncoded('threads.share', { thread, with: 'lee', rights: ['read', 'queue'] })
          assert.isFalse((yield* kernel.invoke(chatBridgeThread, { thread }).pipe(as('lee'))).guestsSwitch, 'no switch for a sharee')
          const flipped = yield* Effect.flip(kernel.invoke(chatBridgeGuests, { thread, rights: 'queue' }).pipe(as('lee')))
          assert.strictEqual(flipped._tag, 'ChatBridgeRefused')
          assert.include(flipped.message, 'owner')
          assert.strictEqual((yield* kernel.invoke(chatBridgeThread, { thread })).guests, 'off', 'nothing changed')
          const off = yield* Effect.flip(kernel.invoke(chatBridgeGuests, { thread, rights: 'off' }).pipe(as('lee')))
          assert.strictEqual(off._tag, 'ChatBridgeRefused', 'turning it off is the same switch')
          // The installation owner (the configured participant, `local` and the server owner token) keeps it.
          assert.isTrue((yield* kernel.invoke(chatBridgeThread, { thread }).pipe(as('local'))).guestsSwitch)
          assert.strictEqual((yield* kernel.invoke(chatBridgeGuests, { thread, rights: 'queue' }).pipe(as('local'))).rights, 'queue')
        }),
      ),
    timeout,
  )

  it.live(
    'with an organization, a viewer may not record a link verdict or draft a plan on the thread; a member may reach the bridge',
    () =>
      session({ sharing: true }, ({ kernel, chat }) =>
        Effect.gen(function* () {
          const thread = yield* bound(kernel, chat)
          yield* kernel.invoke(messagesSend, { thread, parts: [{ _tag: 'Text', text: 'seed' }] })
          yield* chat.nextPost
          yield* kernel.invokeEncoded('orgs.create', { id: 'acme' }).pipe(as('local'))
          yield* kernel.invokeEncoded('members.add', { org: 'acme', participant: 'lee', role: 'viewer' }).pipe(as('local'))
          yield* kernel.invokeEncoded('members.add', { org: 'acme', participant: 'sam', role: 'member' }).pipe(as('local'))
          const verdict = { thread, entry: '2026-12-05-example', status: 'idea', reason: 'why', summary: 'what' } as const
          const plan = { thread, entry: '2026-12-05-example', goal: 'goal', steps: ['one'] as const }
          const byLee = yield* Effect.flip(kernel.invoke(chatBridgeLinksVerdict, verdict).pipe(as('lee')))
          assert.strictEqual(byLee._tag, 'OperationDenied')
          const planByLee = yield* Effect.flip(kernel.invoke(chatBridgeLinksPlan, plan).pipe(as('lee')))
          assert.strictEqual(planByLee._tag, 'OperationDenied')
          const bySam = yield* Effect.flip(kernel.invoke(chatBridgeLinksVerdict, verdict).pipe(as('sam')))
          assert.notStrictEqual(bySam._tag, 'OperationDenied', 'the members guard lets a member through; the bridge then refuses an untracked entry')
        }),
      ),
    timeout,
  )
})
