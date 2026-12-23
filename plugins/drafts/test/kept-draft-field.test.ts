// @vitest-environment happy-dom
import { assert, beforeEach, describe, it } from '@effect/vitest'
import { type Duration, Effect, Fiber, Queue, Ref, Schema, Stream } from 'effect'
import { TestClock } from 'effect/testing'
import { Disconnected } from '@notrecode/transport/client'
import { draftsKeep, type KeptDraft } from '../src/contracts.ts'
import { bindWhenShared } from '../src/ui/composer-presence.ts'
import { emptyOnceShared, followKeptDraft } from '../src/ui/kept-draft.ts'
import type { SharedComposerClient } from '../src/ui/shared-composer.ts'

const thread = 'thread-1'
const sharedDraft = '018f2f6e-7c1a-7b3e-9d52-3a1c5e7f9b20'
const nothing: KeptDraft = { thread, text: '', seq: 0, write: null, emptied: null, updatedAt: 0 }
const decodeKeep = Schema.decodeUnknownEffect(draftsKeep.input)
type Keep = typeof draftsKeep.input.Type

/** One server's kept draft behind the client the page holds, with every write it was asked for. */
const makeServer = Effect.fn('kept draft server')(function* (first: KeptDraft = nothing) {
  const draft = yield* Ref.make(first)
  const writes = yield* Ref.make<ReadonlyArray<Keep>>([])
  /** The next writes land and their answers are lost. */
  const isAnswerLost = yield* Ref.make(false)
  const feed = yield* Queue.unbounded<KeptDraft>()
  yield* Queue.offer(feed, first)
  /** A lost connection takes the feed with it, so only a write sent again learns what became of the first. */
  const change = Effect.fn('kept draft change')(function* (next: KeptDraft) {
    yield* Ref.set(draft, next)
    if (!(yield* Ref.get(isAnswerLost))) yield* Queue.offer(feed, next)
  })
  // oxlint-disable-next-line antislop/no-unknown-parameters -- the decoder entry: a write's input is decoded here, as the server decodes it
  const answer = (operation: string, input: unknown) =>
    Effect.gen(function* () {
      const current = yield* Ref.get(draft)
      if (operation === 'drafts.kept') return current
      if (operation === 'drafts.open') {
        return {
          draft: {
            id: sharedDraft,
            title: 'Shared draft',
            thread,
            message: null,
            project: null,
            owner: null,
            createdBy: 'alice',
            createdAt: 0,
            updatedAt: 0,
            seq: 1,
            characters: 0,
            compactedThrough: 0,
          },
          text: 'half a thought, together',
          state: 'AAA=',
          seq: 1,
        }
      }
      const write = yield* decodeKeep(input).pipe(Effect.orDie)
      yield* Ref.update(writes, all => [...all, write])
      if (current.write !== write.write) {
        if (current.seq !== write.base) return { kept: false, draft: current }
        yield* change({
          thread,
          text: write.text,
          seq: write.base + 1,
          write: write.write,
          emptied: write.text === '' ? (write.emptied ?? 'deleted') : null,
          updatedAt: 0,
        })
      }
      if (yield* Ref.get(isAnswerLost)) return yield* new Disconnected({ message: 'the socket closed' })

      return { kept: true, draft: yield* Ref.get(draft) }
    })
  const client: Pick<SharedComposerClient, 'invoke' | 'stream'> = {
    invoke: (operation, input) =>
      answer(operation.id, input).pipe(Effect.flatMap(value => Schema.decodeUnknownEffect(operation.output)(value).pipe(Effect.orDie))),
    stream: operation => Stream.fromQueue(feed).pipe(Stream.mapEffect(value => Schema.decodeUnknownEffect(operation.output)(value).pipe(Effect.orDie))),
  }

  return { client, draft, writes, isAnswerLost, change }
})

/** Everything already started runs until it waits: the test clock itself waits only for what it wakes. */
const settled = Effect.repeat(Effect.yieldNow, { times: 50 })
const passes = (time: Duration.Input) => Effect.andThen(settled, TestClock.adjust(time))

const makeField = (text = '') => {
  const field = document.createElement('textarea')
  field.value = text
  document.body.append(field)
  return field
}
const type = (field: HTMLTextAreaElement, text: string) =>
  Effect.sync(() => {
    field.value = text
    field.dispatchEvent(new Event('input'))
  })

/** The field followed against the server, with what the composer and the person were told. */
const follow = Effect.fn('follow a field')(function* (server: Effect.Success<ReturnType<typeof makeServer>>, field: HTMLTextAreaElement) {
  const texts: Array<string> = []
  const notices: Array<string> = []
  const fiber = yield* Effect.forkChild(
    followKeptDraft({
      client: server.client,
      threadId: thread,
      field,
      text: value => {
        texts.push(value)
      },
      notice: message => {
        notices.push(message)
      },
    }),
  )
  yield* passes('1 second')

  return { texts, notices, fiber }
})

describe('the composer field and the draft kept for its person', () => {
  beforeEach(() => {
    globalThis.localStorage.clear()
    document.body.replaceChildren()
  })

  // Planted fault: writing on every check instead of once the text is still makes three writes.
  it.effect('typed text is kept once it stops changing, one write for a burst', () =>
    Effect.gen(function* () {
      const server = yield* makeServer()
      const field = makeField()
      const page = yield* follow(server, field)
      for (const text of ['h', 'half a', 'half a thought']) {
        yield* type(field, text)
        yield* passes('1 second')
      }
      yield* passes('10 seconds')

      assert.deepStrictEqual(
        (yield* Ref.get(server.writes)).map(write => write.text),
        ['half a thought'],
      )
      assert.deepStrictEqual(page.texts, [], 'its own write never comes back into the field')
      yield* Fiber.interrupt(page.fiber)
    }),
  )

  it.effect('leaving the field keeps the text at once', () =>
    Effect.gen(function* () {
      const server = yield* makeServer()
      const field = makeField()
      const page = yield* follow(server, field)
      yield* type(field, 'on my way out')
      yield* Effect.sync(() => field.dispatchEvent(new Event('blur')))
      yield* passes('1 millis')

      assert.strictEqual((yield* Ref.get(server.draft)).text, 'on my way out')
      yield* Fiber.interrupt(page.fiber)
    }),
  )

  it.effect('a device that opens the thread shows what another one kept, and says nothing about it', () =>
    Effect.gen(function* () {
      const server = yield* makeServer({ ...nothing, text: 'from the laptop', seq: 3, write: 'laptop' })
      const field = makeField()
      const page = yield* follow(server, field)

      assert.strictEqual(field.value, 'from the laptop')
      assert.deepStrictEqual(page.texts, ['from the laptop'], 'the composer learns its text')
      assert.deepStrictEqual(page.notices, [])
      yield* passes('10 seconds')
      assert.deepStrictEqual(yield* Ref.get(server.writes), [], 'nothing to write back')
      yield* Fiber.interrupt(page.fiber)
    }),
  )

  // Planted fault: showing the server's text as it is loses "please".
  it.effect('text typed on both devices is joined, kept, and the person is told once', () =>
    Effect.gen(function* () {
      const server = yield* makeServer({ ...nothing, text: 'fix the header', seq: 1, write: 'laptop' })
      const field = makeField()
      const page = yield* follow(server, field)
      yield* type(field, 'please fix the header')
      yield* server.change({ ...nothing, text: 'fix the header today', seq: 2, write: 'laptop-2' })
      yield* passes('5 seconds')

      assert.strictEqual(field.value, 'please fix the header today')
      assert.strictEqual((yield* Ref.get(server.draft)).text, 'please fix the header today')
      assert.strictEqual(page.notices.length, 1)
      yield* Fiber.interrupt(page.fiber)
    }),
  )

  // Planted fault: writing '' at the next check, as for a deletion, drops the words of a send that fails a second later.
  it.effect('a field the page emptied for a send waits for the server, and a failed send loses nothing', () =>
    Effect.gen(function* () {
      const server = yield* makeServer({ ...nothing, text: 'ship it', seq: 1, write: 'w' })
      const field = makeField()
      const page = yield* follow(server, field)
      yield* Effect.sync(() => {
        field.value = ''
      })
      yield* passes('3 seconds')
      assert.strictEqual((yield* Ref.get(server.draft)).text, 'ship it')
      yield* Effect.sync(() => {
        field.value = 'ship it'
      })
      yield* passes('20 seconds')
      assert.deepStrictEqual(yield* Ref.get(server.writes), [])

      // This time it is stored: the server says so, on every device.
      yield* server.change({ ...nothing, seq: 2, emptied: 'sent' })
      yield* passes('1 second')
      assert.strictEqual(field.value, '')
      yield* Fiber.interrupt(page.fiber)
    }),
  )

  it.effect('text the person deleted is deleted for their other devices', () =>
    Effect.gen(function* () {
      const server = yield* makeServer({ ...nothing, text: 'never mind', seq: 1, write: 'w' })
      const field = makeField()
      const page = yield* follow(server, field)
      yield* type(field, '')
      yield* passes('3 seconds')

      assert.strictEqual((yield* Ref.get(server.draft)).emptied, 'deleted')
      yield* Fiber.interrupt(page.fiber)
    }),
  )

  // Planted fault: a new write id per try has the retry refused, and the words join themselves.
  it.effect('a write whose answer was lost is sent again as the same write', () =>
    Effect.gen(function* () {
      const server = yield* makeServer()
      const field = makeField()
      const page = yield* follow(server, field)
      yield* Ref.set(server.isAnswerLost, true)
      yield* type(field, 'on a train')
      yield* passes('30 seconds')

      assert.strictEqual(field.value, 'on a train')
      assert.strictEqual((yield* Ref.get(server.draft)).seq, 1)
      const tried = (yield* Ref.get(server.writes)).map(write => write.write)
      assert.isAbove(tried.length, 1, 'it was sent again')
      assert.strictEqual(new Set(tried).size, 1)
      yield* Fiber.interrupt(page.fiber)
    }),
  )

  // Planted fault: rewriting the field during a composition cuts the word the input method holds.
  it.effect('a word being composed is left alone until it is done', () =>
    Effect.gen(function* () {
      const server = yield* makeServer()
      const field = makeField()
      const page = yield* follow(server, field)
      yield* Effect.sync(() => field.dispatchEvent(new Event('compositionstart')))
      yield* server.change({ ...nothing, text: 'from the laptop', seq: 1, write: 'laptop' })
      yield* passes('5 seconds')
      assert.strictEqual(field.value, '')

      yield* Effect.sync(() => field.dispatchEvent(new Event('compositionend')))
      yield* passes('1 second')
      assert.strictEqual(field.value, 'from the laptop')
      yield* Fiber.interrupt(page.fiber)
    }),
  )

  // Planted fault: leaving the kept draft in place brings the words back on the next device after they were sent.
  it.effect('once the shared draft holds the words, the private draft is emptied', () =>
    Effect.gen(function* () {
      const server = yield* makeServer({ ...nothing, text: 'half a thought', seq: 1, write: 'w' })
      const emptying = yield* Effect.forkChild(
        emptyOnceShared({
          client: server.client,
          threadId: thread,
          field: makeField('half a thought, together'),
          revisions: Stream.concat(Stream.make(sharedDraft), Stream.never),
        }),
      )
      yield* passes('2 seconds')

      assert.strictEqual((yield* Ref.get(server.draft)).emptied, 'moved')
      yield* Fiber.interrupt(emptying)
    }),
  )

  // Planted fault: a `bindWhenShared` that ignores `whileAlone` never starts it.
  it.effect('the draft is kept only while nobody else is on the thread', () =>
    Effect.gen(function* () {
      const watchers = [{ participant: 'alice', kind: 'human', name: 'Alice', stale: false }]
      const views = yield* Queue.unbounded<{ readonly watchers: typeof watchers }>()
      yield* Queue.offer(views, { watchers })
      const state = yield* Ref.make('idle')
      const gate = yield* Effect.forkChild(
        bindWhenShared({
          client: {
            participant: { id: 'alice', kind: 'human' },
            generations: Stream.never,
            invoke: () => Effect.never,
            invokeById: () => Effect.never,
            stream: () => Stream.never,
          },
          threadId: thread,
          field: makeField(),
          report: { text: () => undefined },
          presenceOf: () => Stream.fromQueue(views),
          whileAlone: Ref.set(state, 'keeping').pipe(
            Effect.andThen(Effect.never),
            Effect.onInterrupt(() => Ref.set(state, 'stopped')),
          ),
        }),
      )
      yield* passes('1 second')
      assert.strictEqual(yield* Ref.get(state), 'keeping')

      yield* Queue.offer(views, { watchers: [...watchers, { participant: 'bob', kind: 'human', name: 'Bob', stale: false }] })
      yield* passes('1 second')
      assert.strictEqual(yield* Ref.get(state), 'stopped', 'the shared draft takes the field')
      yield* Fiber.interrupt(gate)
    }),
  )
})
