import { assert, describe, it } from '@effect/vitest'
import { withInvocation } from '@notrecode/kernel/invocation'
import type { KernelShape } from '@notrecode/kernel/kernel-service'
import { runsList } from '@notrecode/runs/contracts'
import { messagesSend, threadsCreate } from '@notrecode/threads/contracts'
import { Effect, Schema } from 'effect'
import { chatBridgeBind, chatBridgeGuests, chatBridgeThread } from '../src/index.ts'
import { messagesOf, type Recording, serving, session, textOf } from './harness.ts'

/**
 * Multiplayer M45 (D116, VISION §6 item 24): a person who can post in a Discord thread bridged to a notrecode thread talks
 * to it as the guest `bridge:discord:<user>`, with at most the right the owner picked for that thread — comment or queue,
 * never admin, never another thread — and the agent's answer goes back to the same Discord thread. Off by default.
 */
const timeout = 25_000
const owner = 'discord-owner'
const stranger = 'stranger'
const guest = `bridge:discord:${stranger}`

const say = (chat: Recording, input: { readonly id: string; readonly author: string; readonly text: string; readonly place?: string }) =>
  chat.say({ id: input.id, place: input.place ?? 'place-1', guild: 'guild-1', authorId: input.author, authorName: input.author, text: input.text })

const Grants = Schema.Struct({ grants: Schema.Array(Schema.Struct({ participant: Schema.String, rights: Schema.Array(Schema.String) })) })
const grantsOf = (kernel: KernelShape, thread: string) =>
  Effect.map(kernel.invokeEncoded('threads.access', { thread }), Schema.decodeUnknownSync(Grants)).pipe(
    Effect.map(access => access.grants.map(grant => [grant.participant, [...grant.rights]] as const)),
  )

const Comments = Schema.Struct({ comments: Schema.Array(Schema.Struct({ text: Schema.String, author: Schema.Struct({ id: Schema.String }) })) })
const commentsOf = (kernel: KernelShape, thread: string) =>
  Effect.map(kernel.invokeEncoded('comments.list', { thread }), Schema.decodeUnknownSync(Comments)).pipe(Effect.map(list => list.comments))

const bound = Effect.fnUntraced(function* (kernel: KernelShape, chat: Recording, title = 'Discord guests') {
  const thread = yield* kernel.invoke(threadsCreate, { title })
  yield* kernel.invoke(chatBridgeBind, { thread: thread.id })
  yield* chat.nextPost

  return thread.id
})

/** Waits until the thread holds `count` messages (a guest's send lands through the listener's fiber). */
const settled = (kernel: KernelShape, thread: string, count: number) =>
  messagesOf(kernel, thread).pipe(
    Effect.filterOrFail(messages => messages.length >= count),
    Effect.retry({ times: 60, schedule: undefined }),
    Effect.delay('50 millis'),
    Effect.timeout('6 seconds'),
  )

describe('Discord guests on a bridged thread', () => {
  it.live(
    'are off by default: a stranger’s post stays a plain line from the bridge, starts no turn and is granted nothing',
    () =>
      session({ sharing: true }, ({ kernel, chat }) =>
        Effect.gen(function* () {
          const thread = yield* bound(kernel, chat)
          yield* serving(kernel)
          assert.strictEqual((yield* kernel.invoke(chatBridgeThread, { thread })).guests, 'off')
          yield* say(chat, { id: 'm1', author: stranger, text: 'hello from Discord' })
          const [line] = yield* settled(kernel, thread, 1)
          assert.strictEqual(line?.author.id, 'chat-bridge', 'the bridge relays it as before')
          assert.deepStrictEqual(yield* grantsOf(kernel, thread), [], 'nobody was admitted')
          assert.lengthOf(yield* kernel.invoke(runsList, { threadId: thread, kind: 'agent.turn' }), 0)
        }),
      ),
    timeout,
  )

  it.live(
    'queue: the stranger speaks as bridge:discord:<user>, holds read and queue on this thread only, and the answer comes back to the same Discord thread',
    () =>
      session({ sharing: true }, ({ kernel, chat }) =>
        Effect.gen(function* () {
          const thread = yield* bound(kernel, chat)
          const other = yield* kernel.invoke(threadsCreate, { title: 'Not bridged' })
          yield* serving(kernel)
          const set = yield* kernel.invoke(chatBridgeGuests, { thread, rights: 'queue' })
          assert.strictEqual(set.rights, 'queue')
          assert.strictEqual(set.setBy, 'owner')
          yield* say(chat, { id: 'm1', author: stranger, text: 'can you fix the parser?' })
          const answer = yield* chat.nextPost
          assert.strictEqual(answer.place, 'place-1', 'the same Discord thread')
          assert.include(answer.text, 'parser fixed')
          const messages = yield* messagesOf(kernel, thread)
          const asked = messages.find(message => textOf(message).includes('can you fix the parser?'))
          assert.strictEqual(asked?.author.id, guest, 'the guest is the author, not the bridge')
          assert.deepStrictEqual(yield* grantsOf(kernel, thread), [[guest, ['read', 'queue']]])
          assert.deepStrictEqual(yield* grantsOf(kernel, other.id), [], 'never another thread')
          const refused = yield* Effect.flip(
            kernel
              .invoke(messagesSend, { thread: other.id, parts: [{ _tag: 'Text', text: 'sneaking in' }] })
              .pipe(withInvocation({ participant: { id: guest, kind: 'human' }, scope: { thread: other.id }, correlationId: 'sneak' })),
          )
          assert.isDefined(refused)
        }),
      ),
    timeout,
  )

  it.live(
    'comment: the stranger’s post becomes a comment on the latest message and starts no turn',
    () =>
      session({ sharing: true }, ({ kernel, chat }) =>
        Effect.gen(function* () {
          const thread = yield* bound(kernel, chat)
          yield* kernel.invoke(messagesSend, { thread, parts: [{ _tag: 'Text', text: 'Here is the plan.' }] })
          yield* chat.nextPost
          yield* serving(kernel)
          yield* kernel.invoke(chatBridgeGuests, { thread, rights: 'comment' })
          yield* say(chat, { id: 'm1', author: stranger, text: 'looks risky to me' })
          const comments = yield* commentsOf(kernel, thread).pipe(
            Effect.filterOrFail(list => list.length > 0),
            Effect.retry({ times: 60 }),
            Effect.delay('50 millis'),
            Effect.timeout('6 seconds'),
          )
          assert.deepStrictEqual(
            comments.map(comment => [comment.author.id, comment.text]),
            [[guest, 'looks risky to me']],
          )
          assert.deepStrictEqual(yield* grantsOf(kernel, thread), [[guest, ['read', 'comment']]])
          assert.lengthOf(yield* messagesOf(kernel, thread), 1, 'nothing was queued for the agent')
          assert.lengthOf(yield* kernel.invoke(runsList, { threadId: thread, kind: 'agent.turn' }), 0)
        }),
      ),
    timeout,
  )

  it.live(
    'a guest whose share the owner revoked is told so in one line and is never admitted again',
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
          const refusal = yield* chat.nextPost
          assert.strictEqual(refusal.place, 'place-1')
          assert.include(refusal.text, 'not admitted')
          assert.deepStrictEqual(yield* grantsOf(kernel, thread), [], 'the revoked share was not minted again')
          assert.isUndefined(
            (yield* messagesOf(kernel, thread)).find(message => textOf(message).includes('second')),
            'the refused post never reached the thread',
          )
        }),
      ),
    timeout,
  )

  it.live(
    'the owner’s own posts still prompt as before while guests are on',
    () =>
      session({ sharing: true }, ({ kernel, chat }) =>
        Effect.gen(function* () {
          const thread = yield* bound(kernel, chat)
          yield* serving(kernel)
          yield* kernel.invoke(chatBridgeGuests, { thread, rights: 'comment' })
          yield* say(chat, { id: 'm1', author: owner, text: 'owner asks' })
          assert.include((yield* chat.nextPost).text, 'parser fixed')
          const asked = (yield* messagesOf(kernel, thread)).find(message => textOf(message).includes('owner asks'))
          assert.strictEqual(asked?.author.id, 'chat-bridge')
          assert.deepStrictEqual(yield* grantsOf(kernel, thread), [], 'a prompter is no guest')
        }),
      ),
    timeout,
  )

  it.live(
    'only a person turns guests on, only on a mirrored thread, and only where sharing is on',
    () =>
      Effect.gen(function* () {
        yield* session({ sharing: true }, ({ kernel, chat }) =>
          Effect.gen(function* () {
            const thread = yield* bound(kernel, chat)
            const byAgent = yield* Effect.flip(
              kernel
                .invoke(chatBridgeGuests, { thread, rights: 'queue' })
                .pipe(withInvocation({ participant: { id: 'agent:default', kind: 'agent' }, scope: { thread }, correlationId: 'agent' })),
            )
            assert.include(JSON.stringify(byAgent), 'only a person')
            const loose = yield* kernel.invoke(threadsCreate, { title: 'Not mirrored' })
            const unbound = yield* Effect.flip(kernel.invoke(chatBridgeGuests, { thread: loose.id, rights: 'queue' }))
            assert.strictEqual(unbound._tag, 'ChatBridgeRefused')
          }),
        )
        yield* session({}, ({ kernel, chat }) =>
          Effect.gen(function* () {
            const thread = yield* bound(kernel, chat)
            const solo = yield* Effect.flip(kernel.invoke(chatBridgeGuests, { thread, rights: 'queue' }))
            assert.strictEqual(solo._tag, 'ChatBridgeRefused')
            if (solo._tag === 'ChatBridgeRefused') assert.include(solo.hint, 'notre sharing start')
            const off = yield* kernel.invoke(chatBridgeGuests, { thread, rights: 'off' })
            assert.strictEqual(off.rights, 'off', 'turning guests off always works')
          }),
        )
      }),
    timeout,
  )
})
