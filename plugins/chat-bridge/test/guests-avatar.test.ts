import { assert, describe, it } from '@effect/vitest'
import { contribute, Verdict } from '@notrecode/kernel/contribution'
import type { KernelShape } from '@notrecode/kernel/kernel-service'
import { defineOperation } from '@notrecode/kernel/operation'
import { definePlugin } from '@notrecode/kernel/plugin'
import { threadsCreate } from '@notrecode/threads/contracts'
import { Effect, Schema } from 'effect'
import { ChatGuests } from '../src/guests.ts'
import { chatBridgeBind, chatBridgeEvents, chatBridgeGuests, chatBridgeThread } from '../src/index.ts'
import { type Recording, serving, session } from './harness.ts'

/**
 * Multiplayer M57 (D140): a guest's platform picture lands on their profile, so the timeline and presence show their
 * face. Profiles hold bytes, never a URL: the bridge fetches the picture through the adapter, once per key, and stores
 * the key only once `participants.setFor` took it, so a failure is tried again on the next post, as the name is.
 */
const timeout = 25_000
const stranger = '998877665544'
const guest = `bridge:discord:${stranger}`

/** A real 1x1 PNG: what a platform CDN answers for a picture. */
const png = Uint8Array.from(atob('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg=='), character =>
  character.charCodeAt(0),
)

const say = (chat: Recording, input: { readonly id: string; readonly avatar?: string; readonly text: string }) =>
  chat.say({
    id: input.id,
    place: 'place-1',
    guild: 'guild-1',
    authorId: stranger,
    authorName: 'Ada Lovelace',
    text: input.text,
    ...(input.avatar === undefined ? {} : { authorAvatar: input.avatar }),
  })

const Profile = Schema.Struct({ avatar: Schema.NullOr(Schema.Struct({ hash: Schema.String, mediaType: Schema.String })) })
const avatarOf = (kernel: KernelShape, participant: string) =>
  Effect.map(kernel.invokeEncoded('participants.get', { participant }), each => Schema.decodeUnknownSync(Profile)(each).avatar)

const bound = Effect.fnUntraced(function* (kernel: KernelShape, chat: Recording) {
  const thread = yield* kernel.invoke(threadsCreate, { title: 'Guests with faces' })
  yield* kernel.invoke(chatBridgeBind, { thread: thread.id })
  yield* chat.nextPost

  return thread.id
})

const flakyProfiles = (failing: { on: boolean }) =>
  definePlugin({
    id: 'flaky-profiles',
    version: '1',
    setup: Effect.succeed([
      contribute(defineOperation({ id: 'participants.setFor', kind: 'mutation', input: Schema.Unknown, output: Schema.Unknown })).admit({
        name: 'flaky',
        guard: input =>
          Effect.succeed(
            failing.on && typeof input === 'object' && input !== null && 'avatar' in input
              ? Verdict.deny('participants is briefly unavailable')
              : Verdict.allow,
          ),
      }),
    ]),
  })

describe('chat guests wear their platform picture (M57)', () => {
  it('sniffs PNG, JPEG and WebP and refuses anything else or anything too large', () => {
    assert.strictEqual(ChatGuests.avatarOf(png)?.mediaType, 'image/png')
    assert.strictEqual(ChatGuests.avatarOf(Uint8Array.from([0xff, 0xd8, 0xff, 0xe0, 1, 2]))?.mediaType, 'image/jpeg')
    const webp = Uint8Array.from([0x52, 0x49, 0x46, 0x46, 0, 0, 0, 0, 0x57, 0x45, 0x42, 0x50, 1])
    assert.strictEqual(ChatGuests.avatarOf(webp)?.mediaType, 'image/webp')
    assert.isUndefined(ChatGuests.avatarOf(new TextEncoder().encode('<svg/>')), 'an SVG could carry script')
    assert.isUndefined(ChatGuests.avatarOf(new Uint8Array(0)))
    const huge = new Uint8Array(ChatGuests.maxAvatarBytes + 1)
    huge.set(png)
    assert.isUndefined(ChatGuests.avatarOf(huge), 'larger than participants takes by default')
  })

  it.live(
    'a guest’s picture is fetched once and saved on their profile; a new picture follows them',
    () =>
      session({ sharing: true }, ({ kernel, chat }) =>
        Effect.gen(function* () {
          const thread = yield* bound(kernel, chat)
          yield* serving(kernel)
          chat.pictures.set('hash-1', png)
          assert.isNull(yield* avatarOf(kernel, guest))
          yield* kernel.invoke(chatBridgeGuests, { thread, rights: 'queue' })
          yield* say(chat, { id: 'm1', avatar: 'hash-1', text: 'hello' })
          yield* chat.nextPost
          assert.strictEqual((yield* avatarOf(kernel, guest))?.mediaType, 'image/png')
          yield* say(chat, { id: 'm2', avatar: 'hash-1', text: 'again' })
          yield* chat.nextPost
          assert.deepStrictEqual(chat.pictureFetches, ['hash-1'], 'the same picture is not fetched again')
          const jpeg = Uint8Array.from([0xff, 0xd8, 0xff, 0xe0, 0, 16, 0x4a, 0x46, 0x49, 0x46])
          chat.pictures.set('hash-2', jpeg)
          yield* say(chat, { id: 'm3', avatar: 'hash-2', text: 'new face' })
          yield* chat.nextPost
          assert.strictEqual((yield* avatarOf(kernel, guest))?.mediaType, 'image/jpeg')
        }),
      ),
    timeout,
  )

  it.live(
    'a picture participants refused is tried again on the guest’s next post; a guest without one keeps their initials',
    () => {
      const failing = { on: true }
      return session({ sharing: true, plugins: [flakyProfiles(failing)] }, ({ kernel, chat }) =>
        Effect.gen(function* () {
          const thread = yield* bound(kernel, chat)
          yield* serving(kernel)
          chat.pictures.set('hash-1', png)
          yield* kernel.invoke(chatBridgeGuests, { thread, rights: 'queue' })
          yield* say(chat, { id: 'm0', text: 'no picture yet' })
          yield* chat.nextPost
          assert.deepStrictEqual(chat.pictureFetches, [])
          yield* say(chat, { id: 'm1', avatar: 'hash-1', text: 'hello' })
          yield* chat.nextPost
          assert.isNull(yield* avatarOf(kernel, guest), 'the first try failed')
          failing.on = false
          yield* say(chat, { id: 'm2', avatar: 'hash-1', text: 'again' })
          yield* chat.nextPost
          assert.strictEqual((yield* avatarOf(kernel, guest))?.mediaType, 'image/png', 'the same picture, stored this time')
          assert.deepStrictEqual(chat.pictureFetches, ['hash-1', 'hash-1'])
        }),
      )
    },
    timeout,
  )

  it.live(
    'a thread says which platform it is bridged to; platform events for another platform answer 404',
    () =>
      session({ sharing: true }, ({ kernel, chat }) =>
        Effect.gen(function* () {
          const thread = yield* bound(kernel, chat)
          assert.strictEqual((yield* kernel.invoke(chatBridgeThread, { thread })).platform, 'discord')
          const answer = yield* kernel.invoke(chatBridgeEvents, { platform: 'slack', headers: {}, body: '{}' })
          assert.strictEqual(answer.status, 404)
        }),
      ),
    timeout,
  )
})
