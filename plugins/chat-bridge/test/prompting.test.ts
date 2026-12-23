import { assert, describe, it } from '@effect/vitest'
import type { ModelRequest } from '@notrecode/models/contracts'
import { runsList, runsWatch } from '@notrecode/runs/contracts'
import { messagesWatch, threadsCreate } from '@notrecode/threads/contracts'
import { Effect, Stream } from 'effect'
import { chatBridgeBind, chatBridgeBindings, chatBridgeRoute, chatBridgeStatus } from '../src/index.ts'
import { messagesOf, serving, session, textOf } from './harness.ts'

/** The scripted agent answers with the route it was called on, so a post in chat names the model, effort and profile. */
const script = (request: ModelRequest) => ({
  text: [`route model=${request.model} effort=${request.reasoningEffort ?? 'none'} system=${request.system ?? ''}`],
})

const owner = 'discord-owner'
const options = { script, agents: [{ id: 'reviewer', systemPrompt: 'You are the reviewer.' }] }
const timeout = 20_000

const message = (input: { readonly id: string; readonly author: string; readonly text: string }) => ({
  id: input.id,
  place: 'place-1',
  guild: 'guild-1',
  authorId: input.author,
  authorName: input.author,
  text: input.text,
})

const bound = Effect.fnUntraced(function* (
  kernel: Parameters<Parameters<typeof session>[1]>[0]['kernel'],
  chat: Parameters<Parameters<typeof session>[1]>[0]['chat'],
) {
  const thread = yield* kernel.invoke(threadsCreate, { title: 'Discord prompting' })
  yield* kernel.invoke(chatBridgeBind, { thread: thread.id })
  yield* chat.nextPost
  yield* serving(kernel)

  return thread.id
})

describe('prompting from chat', () => {
  it.live(
    'uses the didi profile on a new Discord thread until /profile switches it',
    () =>
      session({ script, profile: null, agents: [{ id: 'didi', systemPrompt: 'Didi fixture.', model: 'scripted/fast' }] }, ({ kernel, chat }) =>
        Effect.gen(function* () {
          yield* serving(kernel)
          yield* chat.say({ ...message({ id: 'starter', author: owner, text: 'Start here' }), place: 'channel-1' })
          yield* chat.nextPost
          assert.include((yield* chat.nextPost).text, 'route model=scripted/fast effort=none system=Didi fixture.')
          const thread = (yield* kernel.invoke(chatBridgeBindings, {})).bindings[0]?.thread ?? ''
          const first = (yield* kernel.invoke(runsList, { threadId: thread, kind: 'agent.turn' }))[0]
          assert.isDefined(first)
          yield* kernel.stream(runsWatch, { runId: first.runId }).pipe(
            Stream.filter(entry => entry.event._tag === 'Lifecycle' && entry.event.state === 'completed'),
            Stream.runHead,
            Effect.timeout('4 seconds'),
          )
          const switched = yield* chat.command({ id: 'switch', kind: 'run', name: 'profile', value: 'default', place: 'place-1', authorId: owner })
          assert.deepStrictEqual(switched, { _tag: 'Reply', text: 'Next turns here use default.' })
          yield* chat.say(message({ id: 'reply', author: owner, text: 'Now answer as the default' }))
          assert.include((yield* chat.nextPost).text, 'route model=scripted/default effort=none system=You are agent default.')
        }),
      ),
    timeout,
  )
  it.live(
    'starts a turn for the owner’s message and posts the answer back; a stranger’s message starts none',
    () =>
      session(options, ({ kernel, chat }) =>
        Effect.gen(function* () {
          const thread = yield* bound(kernel, chat)
          yield* chat.say(message({ id: 'd-1', author: 'stranger', text: 'run something' }))
          yield* chat.say(message({ id: 'd-2', author: owner, text: 'fix the parser' }))
          const answer = yield* chat.nextPost
          assert.include(answer.text, 'route model=scripted/default effort=none system=You are agent default.')
          assert.strictEqual(answer.text.split('\n')[0], '**🤖 default · scripted/default**')
          const runs = yield* kernel.invoke(runsList, { threadId: thread, kind: 'agent.turn' })
          assert.strictEqual(runs.length, 1, 'one turn: the owner’s, never the stranger’s')
        }),
      ),
    timeout,
  )

  it.live(
    'sets the thread’s model, effort and profile from slash commands, and the next owner turn runs on them',
    () =>
      session(options, ({ kernel, chat }) =>
        Effect.gen(function* () {
          const thread = yield* bound(kernel, chat)
          const command = (name: 'model' | 'effort' | 'profile', value: string) =>
            chat.command({ id: `c-${name}`, kind: 'run', name, value, place: 'place-1', authorId: owner })
          const model = yield* command('model', 'scripted/fast')
          assert.deepStrictEqual(model, { _tag: 'Reply', text: 'Next turns here use scripted/fast.' })
          yield* command('effort', 'high')
          yield* command('profile', 'reviewer')
          const route = (yield* kernel.invoke(chatBridgeBindings, {})).bindings.find(binding => binding.thread === thread)?.route
          assert.deepStrictEqual(route, { model: 'scripted/fast', effort: 'high', agent: 'reviewer' })
          yield* chat.say(message({ id: 'd-3', author: owner, text: 'review it' }))
          const answer = yield* chat.nextPost
          assert.include(answer.text, 'route model=scripted/fast effort=high system=You are the reviewer.')
          assert.strictEqual(answer.text.split('\n')[0], '**🤖 reviewer · scripted/fast**')
        }),
      ),
    timeout,
  )

  it.live(
    'refuses a stranger’s slash command privately and changes nothing; a bad value names the choices',
    () =>
      session(options, ({ kernel, chat }) =>
        Effect.gen(function* () {
          const thread = yield* bound(kernel, chat)
          const refused = yield* chat.command({ id: 'c-1', kind: 'run', name: 'model', value: 'scripted/fast', place: 'place-1', authorId: 'stranger' })
          assert.strictEqual(refused._tag, 'Reply')
          assert.include(refused._tag === 'Reply' ? refused.text : '', 'chat-bridge.prompters')
          const unknown = yield* chat.command({ id: 'c-2', kind: 'run', name: 'profile', value: 'ghost', place: 'place-1', authorId: owner })
          assert.include(unknown._tag === 'Reply' ? unknown.text : '', 'reviewer')
          const route = (yield* kernel.invoke(chatBridgeBindings, {})).bindings.find(binding => binding.thread === thread)?.route
          assert.deepStrictEqual(route, { model: null, effort: null, agent: null })
          yield* kernel.invoke(chatBridgeRoute, { thread, model: 'scripted/fast' })
          const viaOperation = (yield* kernel.invoke(chatBridgeBindings, {})).bindings.find(binding => binding.thread === thread)?.route
          assert.strictEqual(viaOperation?.model, 'scripted/fast', 'the same route is a typed operation on every channel')
        }),
      ),
    timeout,
  )

  it.live(
    'suggests models and profiles from their operations while the owner types',
    () =>
      session(options, ({ kernel, chat }) =>
        Effect.gen(function* () {
          yield* bound(kernel, chat)
          const models = yield* chat.command({ id: 'c-3', kind: 'suggest', name: 'model', value: 'fast', place: 'place-1', authorId: owner })
          assert.deepStrictEqual(models, { _tag: 'Choices', choices: ['scripted/fast'] })
          const profiles = yield* chat.command({ id: 'c-4', kind: 'suggest', name: 'profile', value: '', place: 'place-1', authorId: owner })
          assert.deepStrictEqual(profiles, { _tag: 'Choices', choices: ['default', 'reviewer'] })
          const efforts = yield* chat.command({ id: 'c-5', kind: 'suggest', name: 'effort', value: '', place: 'place-1', authorId: owner })
          assert.deepStrictEqual(efforts, { _tag: 'Choices', choices: ['off', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max', 'ultra', 'persistent'] })
        }),
      ),
    timeout,
  )

  it.live(
    'lets anyone prompt when the setting says all, and nobody in a channel the setting leaves out',
    () =>
      Effect.gen(function* () {
        yield* session({ ...options, prompters: 'all' }, ({ kernel, chat }) =>
          Effect.gen(function* () {
            yield* bound(kernel, chat)
            yield* chat.say(message({ id: 'd-1', author: 'stranger', text: 'run it' }))
            assert.include((yield* chat.nextPost).text, 'route model=scripted/default')
          }),
        )
        yield* session({ ...options, promptChannels: ['channel-2'] }, ({ kernel, chat }) =>
          Effect.gen(function* () {
            const thread = yield* bound(kernel, chat)
            const refused = yield* chat.command({ id: 'c-1', kind: 'run', name: 'model', value: 'scripted/fast', place: 'place-1', authorId: owner })
            assert.include(refused._tag === 'Reply' ? refused.text : '', 'chat-bridge.prompters')
            yield* chat.say(message({ id: 'd-2', author: owner, text: 'run it' }))
            yield* chat.say(message({ id: 'd-3', author: 'stranger', text: 'marker' }))
            // Inbound messages are handled in order: once the marker is in the thread, the owner's message was handled too.
            yield* kernel.stream(messagesWatch, { thread }).pipe(
              Stream.filter(event =>
                event._tag === 'Delta'
                  ? textOf(event.message).includes('marker')
                  : event._tag === 'Snapshot' && event.messages.some(each => textOf(each).includes('marker')),
              ),
              Stream.runHead,
              Effect.timeout('6 seconds'),
            )
            const runs = yield* kernel.invoke(runsList, { threadId: thread, kind: 'agent.turn' })
            assert.strictEqual(runs.length, 0, 'a mirror outside the allowed channels starts no turn, even the owner’s')
          }),
        )
      }),
    2 * timeout,
  )

  it.live(
    'starts a new mirrored thread and its turn from an allowed person’s top-level post in a bound channel; nobody else’s',
    () =>
      session(options, ({ kernel, chat }) =>
        Effect.gen(function* () {
          yield* serving(kernel)
          yield* chat.say({ id: 'top-stranger', place: 'channel-1', guild: 'guild-1', authorId: 'stranger', authorName: 'stranger', text: 'do my homework' })
          yield* chat.say({ id: 'top-elsewhere', place: 'channel-7', guild: 'guild-1', authorId: owner, authorName: owner, text: 'not a bound channel' })
          yield* chat.say({
            id: 'top-1',
            place: 'channel-1',
            guild: 'guild-1',
            authorId: owner,
            authorName: owner,
            text: 'Fix the flaky login test\nit fails on CI',
          })
          const header = yield* chat.nextPost
          assert.strictEqual(header.place, 'place-1')
          const answer = yield* chat.nextPost
          assert.strictEqual(answer.place, 'place-1')
          assert.include(answer.text, 'route model=scripted/default')
          assert.deepStrictEqual(chat.opened, [{ name: 'Fix the flaky login test', channel: 'channel-1', guild: 'guild-1', fromMessage: 'top-1' }])
          const bindings = (yield* kernel.invoke(chatBridgeBindings, {})).bindings
          assert.strictEqual(bindings.length, 1, 'one new mirror: the stranger and the unbound channel open none')
          const thread = bindings[0]?.thread ?? ''
          const fromChat = (yield* messagesOf(kernel, thread)).filter(each => each.author.id === 'chat-bridge').map(textOf)
          assert.deepStrictEqual(fromChat, ['discord-owner (Discord): Fix the flaky login test\nit fails on CI'])
          const runs = yield* kernel.invoke(runsList, { threadId: thread, kind: 'agent.turn' })
          assert.strictEqual(runs.length, 1)
        }),
      ),
    timeout,
  )

  it.live(
    'status says whose messages start a turn, and names the repair when the platform could not say who owns the bot',
    () =>
      Effect.gen(function* () {
        const known = yield* session(options, ({ kernel }) => kernel.invoke(chatBridgeStatus, {}))
        assert.deepStrictEqual(known.prompting, { who: 'the Discord bot’s owner', hint: null })
        const unknown = yield* session({ ...options, owners: [] }, ({ kernel }) => kernel.invoke(chatBridgeStatus, {}))
        assert.strictEqual(unknown.prompting.who, 'nobody yet')
        assert.include(unknown.prompting.hint ?? '', 'notre config set chat-bridge.prompters')
        const listed = yield* session({ ...options, prompters: ['123456789'] }, ({ kernel }) => kernel.invoke(chatBridgeStatus, {}))
        assert.deepStrictEqual(listed.prompting, { who: '1 listed Discord account (chat-bridge.prompters)', hint: null })
      }),
    timeout,
  )

  it.live(
    'a turn started from chat that fails says so in the mirror, with the command that shows why',
    () =>
      session({ ...options, script: () => ({ fail: 'auth' }) }, ({ kernel, chat }) =>
        Effect.gen(function* () {
          yield* bound(kernel, chat)
          yield* chat.say(message({ id: 'fails', author: owner, text: 'answer me' }))
          const note = yield* chat.nextPost
          assert.strictEqual(note.place, 'place-1')
          assert.match(note.text, /^The turn failed\. `notre runs show [0-9a-f]{8}` says why; reply here to try again\.$/u)
        }),
      ),
    timeout,
  )
})
