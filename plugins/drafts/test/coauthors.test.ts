import { makeKernelWithBus } from '@notrecode/events-bus/testing'
import { contribute } from '@notrecode/kernel/contribution'
import { withInvocation } from '@notrecode/kernel/invocation'
import { defineOperation } from '@notrecode/kernel/operation'
import { definePlugin } from '@notrecode/kernel/plugin'
import type { KernelShape } from '@notrecode/kernel/kernel-service'
import { assert, describe, it } from '@effect/vitest'
import { Effect, Exit, Schema } from 'effect'
import { draftCoauthorsKind } from '../src/coauthors.ts'
import { draftsClaim } from '../src/contracts.ts'
import { draftsPlugin } from '../src/index.ts'
import { human } from '@notrecode/kernel-test/invocation'
import { alice, bob, clientFrom, database, getDraft, openComposer, push } from './harness.ts'

/**
 * Multiplayer M41 (D109): a message sent from a composer others typed in records them, so the timeline can say "with
 * Lee". The drafts plugin is the only one that knows who typed which characters, so it hooks `messages.send` itself; the
 * stand-in below is that operation's shape without the threads plugin, which depends on drafts and not the other way.
 */
const Part = Schema.Union([Schema.TaggedStruct('Text', { text: Schema.String }), Schema.TaggedStruct('Extension', { kind: Schema.String, data: Schema.Json })])
const messagesSend = defineOperation({
  id: 'messages.send',
  kind: 'mutation',
  exposure: ['default'],
  description: 'The threads plugin’s send, as the drafts plugin sees it: a thread and its parts.',
  input: Schema.Struct({ thread: Schema.String, parts: Schema.Array(Part) }),
  output: Schema.Struct({ thread: Schema.String, parts: Schema.Array(Part) }),
  error: Schema.Never,
})
const threadsStandIn = definePlugin({
  id: 'threads-stand-in',
  version: '1.0.0',
  operations: [messagesSend],
  setup: Effect.succeed([contribute(messagesSend).impl({ name: 'echo', strength: 'default', run: input => Effect.succeed(input) })]),
})

const send = (kernel: KernelShape, thread: string, text: string, as = alice) =>
  kernel.invoke(messagesSend, { thread, parts: [{ _tag: 'Text', text }] }).pipe(withInvocation(as))

const coauthorsOf = (message: typeof messagesSend.output.Type) =>
  message.parts.flatMap(part => (part._tag === 'Extension' && part.kind === draftCoauthorsKind ? [part.data] : []))

describe('co-typed sends (M41, D109)', () => {
  it.effect('a send from a composer another person typed in records them once, and nothing else does', () =>
    Effect.gen(function* () {
      const kernel = yield* makeKernelWithBus([draftsPlugin, threadsStandIn])
      const opened = yield* openComposer(kernel, 'thread-1')
      const mine = clientFrom(opened.state)
      mine.append('ship the fix')
      yield* push(kernel, opened.draft.id, mine, alice)
      const shared = yield* openComposer(kernel, 'thread-1', bob)
      const bobs = clientFrom(shared.state)
      bobs.append(' today')
      yield* push(kernel, opened.draft.id, bobs, bob)

      // Another caller, or other words, take nothing: the claim names who pressed Send and what they sent.
      const claimed = yield* kernel.invoke(draftsClaim, { draftId: opened.draft.id, seq: 2, text: 'ship the fix today' }).pipe(withInvocation(alice))
      assert.isTrue(claimed.claimed)
      assert.deepStrictEqual(coauthorsOf(yield* send(kernel, 'thread-1', 'ship the fix today', bob)), [], 'Bob did not claim this send')
      assert.deepStrictEqual(coauthorsOf(yield* send(kernel, 'thread-1', 'something else')), [], 'other words are another message')
      assert.deepStrictEqual(coauthorsOf(yield* send(kernel, 'thread-2', 'ship the fix today')), [], 'another thread is another composer')

      const sent = yield* send(kernel, 'thread-1', 'ship the fix today')
      assert.deepStrictEqual(coauthorsOf(sent), [{ people: [{ id: 'bob', kind: 'human' }] }], 'the claimed send names Bob, never Alice herself')
      assert.deepStrictEqual(
        sent.parts.filter(part => part._tag === 'Text'),
        [{ _tag: 'Text', text: 'ship the fix today' }],
        'the words are untouched',
      )
      assert.deepStrictEqual(coauthorsOf(yield* send(kernel, 'thread-1', 'ship the fix today')), [], 'one claim records one message')
      mine.close()
      bobs.close()
    }).pipe(Effect.provide(database)),
  )

  it.effect('a claim reads the revision it names, so a composer the page cleared before claiming still names who typed it', () =>
    Effect.gen(function* () {
      const kernel = yield* makeKernelWithBus([draftsPlugin, threadsStandIn])
      const opened = yield* openComposer(kernel, 'thread-1')
      const mine = clientFrom(opened.state)
      mine.append('ship the fix')
      yield* push(kernel, opened.draft.id, mine, alice)
      const bobs = clientFrom((yield* openComposer(kernel, 'thread-1', bob)).state)
      bobs.append(' today')
      yield* push(kernel, opened.draft.id, bobs, bob)
      // Alice's page empties the field as Send is pressed, and that edit can reach the server before the claim of revision 2.
      const cleared = clientFrom((yield* openComposer(kernel, 'thread-1')).state)
      cleared.doc.getText('text').delete(0, 'ship the fix today'.length)
      yield* push(kernel, opened.draft.id, cleared, alice)

      assert.isTrue((yield* kernel.invoke(draftsClaim, { draftId: opened.draft.id, seq: 2, text: 'ship the fix today' }).pipe(withInvocation(alice))).claimed)
      assert.deepStrictEqual(coauthorsOf(yield* send(kernel, 'thread-1', 'ship the fix today')), [{ people: [{ id: 'bob', kind: 'human' }] }])
      for (const client of [mine, bobs, cleared]) client.close()
    }).pipe(Effect.provide(database)),
  )

  it.effect('a claim names only the people whose words the claimed text holds, so other words never send as co-typed', () =>
    Effect.gen(function* () {
      const kernel = yield* makeKernelWithBus([draftsPlugin, threadsStandIn])
      const opened = yield* openComposer(kernel, 'thread-1')
      const mine = clientFrom(opened.state)
      mine.append('ship the fix')
      yield* push(kernel, opened.draft.id, mine, alice)
      const bobs = clientFrom((yield* openComposer(kernel, 'thread-1', bob)).state)
      bobs.append(' today')
      yield* push(kernel, opened.draft.id, bobs, bob)

      // Revision 2 holds Bob's words, but the text Alice claims and sends does not: it is hers alone, not "with Bob".
      assert.isTrue(
        (yield* kernel.invoke(draftsClaim, { draftId: opened.draft.id, seq: 2, text: 'drop the prod database' }).pipe(withInvocation(alice))).claimed,
      )
      assert.deepStrictEqual(coauthorsOf(yield* send(kernel, 'thread-1', 'drop the prod database')), [], 'Bob typed none of these words')

      // Alice's last keys not reached the server yet: the text she claims holds Bob's words and more of hers.
      mine.append(', then rest')
      assert.isTrue(
        (yield* kernel.invoke(draftsClaim, { draftId: opened.draft.id, seq: 2, text: 'ship the fix today, then rest' }).pipe(withInvocation(alice))).claimed,
      )
      assert.deepStrictEqual(coauthorsOf(yield* send(kernel, 'thread-1', 'ship the fix today, then rest')), [{ people: [{ id: 'bob', kind: 'human' }] }])
      mine.close()
      bobs.close()
    }).pipe(Effect.provide(database)),
  )

  it.effect('a writer whose words were all deleted, a draft typed alone, and a part a caller made up record no one', () =>
    Effect.gen(function* () {
      const kernel = yield* makeKernelWithBus([draftsPlugin, threadsStandIn])
      const opened = yield* openComposer(kernel, 'thread-1')
      const mine = clientFrom(opened.state)
      mine.append('hello')
      yield* push(kernel, opened.draft.id, mine, alice)
      const bobs = clientFrom((yield* openComposer(kernel, 'thread-1', bob)).state)
      bobs.append(' there')
      yield* push(kernel, opened.draft.id, bobs, bob)
      // Alice takes Bob's words back out before sending: the message is hers alone.
      const latest = clientFrom((yield* openComposer(kernel, 'thread-1')).state)
      latest.doc.getText('text').delete(5, 6)
      yield* push(kernel, opened.draft.id, latest, alice)
      assert.isTrue((yield* kernel.invoke(draftsClaim, { draftId: opened.draft.id, seq: 3, text: 'hello' }).pipe(withInvocation(alice))).claimed)
      assert.deepStrictEqual(coauthorsOf(yield* send(kernel, 'thread-1', 'hello')), [], 'deleted words leave no co-author')

      // Alone in another thread's composer, with a forged part: the send carries neither.
      const solo = yield* openComposer(kernel, 'thread-2')
      const typed = clientFrom(solo.state)
      typed.append('mine only')
      yield* push(kernel, solo.draft.id, typed, alice)
      assert.isTrue((yield* kernel.invoke(draftsClaim, { draftId: solo.draft.id, seq: 1, text: 'mine only' }).pipe(withInvocation(alice))).claimed)
      const forged = yield* kernel
        .invoke(messagesSend, {
          thread: 'thread-2',
          parts: [
            { _tag: 'Text', text: 'mine only' },
            { _tag: 'Extension', kind: draftCoauthorsKind, data: { people: [{ id: 'mallory', kind: 'human' }] } },
          ],
        })
        .pipe(withInvocation(alice))
      assert.deepStrictEqual(coauthorsOf(forged), [], 'a co-author only the server derived is ever recorded')
      for (const client of [mine, bobs, latest, typed]) client.close()
    }).pipe(Effect.provide(database)),
  )
  it.effect("an update written under another person's Yjs client is refused, so nobody is credited with words they never typed (M43)", () =>
    Effect.gen(function* () {
      const mallory = human('mallory')
      const kernel = yield* makeKernelWithBus([draftsPlugin, threadsStandIn])
      const opened = yield* openComposer(kernel, 'thread-1')
      const mine = clientFrom(opened.state)
      mine.append('ship the fix')
      yield* push(kernel, opened.draft.id, mine, alice)

      // Mallory crafts her edit under Alice's client id: the CRDT would file her words as Alice's own stretch.
      const forged = clientFrom((yield* openComposer(kernel, 'thread-1', mallory)).state)
      forged.doc.clientID = mine.doc.clientID
      forged.append(' and drop prod')
      const refused = yield* Effect.exit(push(kernel, opened.draft.id, forged, mallory))
      assert.isTrue(Exit.isFailure(refused), 'an update extending a client bound to Alice is not Mallory’s to send')
      assert.include(JSON.stringify(refused), 'DraftInputInvalid')
      assert.strictEqual((yield* getDraft(kernel, opened.draft.id)).text, 'ship the fix', 'the refused edit changed nothing')

      // Her own client still writes, and is credited to her alone.
      const own = clientFrom((yield* openComposer(kernel, 'thread-1', mallory)).state)
      own.append(' and drop prod')
      yield* push(kernel, opened.draft.id, own, mallory)
      const seq = (yield* getDraft(kernel, opened.draft.id)).draft.seq
      assert.isTrue((yield* kernel.invoke(draftsClaim, { draftId: opened.draft.id, seq, text: ' and drop prod' }).pipe(withInvocation(mallory))).claimed)
      assert.deepStrictEqual(coauthorsOf(yield* send(kernel, 'thread-1', ' and drop prod', mallory)), [], 'Alice typed none of these words')
      for (const client of [mine, forged, own]) client.close()
    }).pipe(Effect.provide(database)),
  )
})
