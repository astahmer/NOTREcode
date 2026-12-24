import * as NodeServices from '@effect/platform-node/NodeServices'
import { assert, describe, it } from '@effect/vitest'
import { agentContext } from '@notrecode/agent-loop/context'
import { agentRun, agentSteer } from '@notrecode/agent-loop/contracts'
import {
  annotationsAdd,
  annotationsList,
  annotationsRemove,
  annotationsReveal,
  annotationsSend,
  annotationsUpdate,
  annotationsWatch,
  type AnnotationEvent,
} from '@notrecode/annotations/contracts'
import { agentQueueAdd, agentQueueRemove } from '@notrecode/agent-loop/queue'
import { contribute } from '@notrecode/kernel/contribution'
import { withInvocation } from '@notrecode/kernel/invocation'
import { Kernel } from '@notrecode/kernel/kernel-service'
import { defineOperation } from '@notrecode/kernel/operation'
import { definePlugin } from '@notrecode/kernel/plugin'
import type { ModelRequest } from '@notrecode/models/contracts'
import { Message, messagesList, messagesSend, messagesWatch, Quotes, threadsCreate, threadsGet } from '@notrecode/threads/contracts'
import { describeError } from '@notrecode/web-plugin/errors'
import { Deferred, Effect, Fiber, Queue, Schema, Stream } from 'effect'
import { SqlClient } from 'effect/sql'
import { scratch, session } from './harness.ts'

/**
 * Annotations end to end on the runtime a release boots: drafts are one person's on one thread, the next message that
 * person sends carries them as quote parts and settles them, and the agent's prompt reads each quote with its comment.
 */

const as = (id: string) => withInvocation({ participant: { id, kind: 'human' }, scope: {}, correlationId: `test:${id}` })

describe('annotations', () => {
  it.live('keeps drafts per person and thread: add, edit, delete one, delete all, never on a thread that is not there', () =>
    Effect.gen(function* () {
      const dirs = yield* scratch
      yield* session(
        { home: dirs.home, turns: [] },
        Effect.gen(function* () {
          const kernel = yield* Kernel
          const thread = yield* kernel.invoke(threadsCreate, { title: 'Review' })
          yield* kernel.invoke(annotationsAdd, { threadId: thread.id, text: 'Use a queue', comment: 'why not a lock?' }).pipe(as('alice'))
          const added = yield* kernel.invoke(annotationsAdd, { threadId: thread.id, text: '  the retry loop  ', messageId: 'm1' }).pipe(as('alice'))
          assert.deepStrictEqual(
            added.annotations.map(annotation => [annotation.index, annotation.text, annotation.comment, annotation.messageId]),
            [
              [1, 'Use a queue', 'why not a lock?', ''],
              [2, 'the retry loop', '', 'm1'],
            ],
            'numbered in the order they were made; the passage is trimmed',
          )
          assert.lengthOf((yield* kernel.invoke(annotationsList, { threadId: thread.id }).pipe(as('bob'))).annotations, 0, "bob never sees alice's drafts")

          const second = added.annotations[1]?.id ?? ''
          const edited = yield* kernel.invoke(annotationsUpdate, { threadId: thread.id, id: second, comment: 'retry forever?' }).pipe(as('alice'))
          assert.strictEqual(edited.annotations[1]?.comment, 'retry forever?')
          const bobs = yield* Effect.flip(kernel.invoke(annotationsUpdate, { threadId: thread.id, id: second, comment: 'mine' }).pipe(as('bob')))
          assert.strictEqual(bobs._tag, 'AnnotationNotFound', "bob cannot edit alice's draft")

          const left = yield* kernel.invoke(annotationsRemove, { threadId: thread.id, id: added.annotations[0]?.id ?? '', confirm: true }).pipe(as('alice'))
          assert.deepStrictEqual(
            left.annotations.map(annotation => [annotation.index, annotation.text]),
            [[1, 'the retry loop']],
            'the numbers close up',
          )
          assert.lengthOf((yield* kernel.invoke(annotationsRemove, { threadId: thread.id, confirm: true }).pipe(as('alice'))).annotations, 0)
          const unknown = yield* Effect.flip(kernel.invoke(annotationsAdd, { threadId: 'no-such-thread', text: 'x' }))
          assert.strictEqual(unknown._tag, 'AnnotationThreadUnknown', 'a draft needs a thread to ride with')
        }),
      )
    }).pipe(Effect.provide(NodeServices.layer), Effect.scoped),
  )

  // Owner 2026-12-11: clicking Annotate several times added the same annotation several times.
  it.live('the same idempotency key adds one draft, even sent twice at once; another person, key or thread adds its own', () =>
    Effect.gen(function* () {
      const dirs = yield* scratch
      yield* session(
        { home: dirs.home, turns: [] },
        Effect.gen(function* () {
          const kernel = yield* Kernel
          const thread = yield* kernel.invoke(threadsCreate, { title: 'Twice' })
          const once = { threadId: thread.id, text: 'the retry loop', comment: 'why?', idempotencyKey: 'click-0001' }
          yield* Effect.all(
            [kernel.invoke(annotationsAdd, once), kernel.invoke(annotationsAdd, once)].map(add => add.pipe(as('alice'))),
            { concurrency: 2 },
          )
          const again = yield* kernel.invoke(annotationsAdd, once).pipe(as('alice'))
          assert.lengthOf(again.annotations, 1, 'a repeated key adds nothing')
          assert.lengthOf((yield* kernel.invoke(annotationsAdd, { ...once, idempotencyKey: 'click-0002' }).pipe(as('alice'))).annotations, 2)
          assert.lengthOf((yield* kernel.invoke(annotationsAdd, once).pipe(as('bob'))).annotations, 1, "bob's key is his own")
          const elsewhere = yield* kernel.invoke(threadsCreate, { title: 'Elsewhere' })
          const there = yield* kernel.invoke(annotationsAdd, { ...once, threadId: elsewhere.id }).pipe(as('alice'))
          assert.lengthOf(there.annotations, 1, 'the same key in another thread is another draft')
        }),
      )
    }).pipe(Effect.provide(NodeServices.layer), Effect.scoped),
  )

  // Owner 2026-12-24: an annotation can be deleted while it is still being saved, and nothing deleted comes back.
  it.live('a draft deleted by its key stays deleted when its add arrives after the delete, or again', () =>
    Effect.gen(function* () {
      const dirs = yield* scratch
      yield* session(
        { home: dirs.home, turns: [] },
        Effect.gen(function* () {
          const kernel = yield* Kernel
          const thread = yield* kernel.invoke(threadsCreate, { title: 'Late' })
          const add = (idempotencyKey: string) =>
            kernel.invoke(annotationsAdd, { threadId: thread.id, text: 'the retry loop', idempotencyKey }).pipe(as('alice'))
          const remove = (idempotencyKey: string) => kernel.invoke(annotationsRemove, { threadId: thread.id, idempotencyKey, confirm: true }).pipe(as('alice'))
          assert.lengthOf((yield* remove('click-0001')).annotations, 0, 'nothing arrived yet: that is no error')
          assert.lengthOf((yield* add('click-0001')).annotations, 0, 'the add that arrives late adds nothing')
          assert.lengthOf((yield* add('click-0002')).annotations, 1)
          assert.lengthOf((yield* remove('click-0002')).annotations, 0)
          assert.lengthOf((yield* remove('click-0002')).annotations, 0, 'a delete made again is no error')
          assert.lengthOf((yield* add('click-0002')).annotations, 0, 'an add made again brings nothing back')
          const kept = yield* add('click-0003')
          yield* kernel.invoke(annotationsRemove, { threadId: thread.id, id: kept.annotations[0]?.id ?? '', confirm: true }).pipe(as('alice'))
          assert.lengthOf((yield* add('click-0003')).annotations, 0, 'nor after a delete by id')
          const bobs = yield* kernel.invoke(annotationsAdd, { threadId: thread.id, text: 'mine', idempotencyKey: 'click-0001' }).pipe(as('bob'))
          assert.lengthOf(bobs.annotations, 1, "alice's delete says nothing about bob's key")
        }),
      )
    }).pipe(Effect.provide(NodeServices.layer), Effect.scoped),
  )

  it.live('a draft a message took is not added again by a repeated add', () =>
    Effect.gen(function* () {
      const dirs = yield* scratch
      yield* session(
        { home: dirs.home, turns: [] },
        Effect.gen(function* () {
          const kernel = yield* Kernel
          const thread = yield* kernel.invoke(threadsCreate, { title: 'Sent' })
          const add = kernel.invoke(annotationsAdd, { threadId: thread.id, text: 'the retry loop', idempotencyKey: 'click-0001' })
          const annotations = (yield* add).annotations.map(annotation => annotation.id)
          yield* kernel.invoke(messagesSend, { thread: thread.id, parts: [{ _tag: 'Text', text: 'See my note' }], annotations })
          assert.lengthOf((yield* add).annotations, 0)
        }),
      )
    }).pipe(Effect.provide(NodeServices.layer), Effect.scoped),
  )

  it.live('the next message carries the drafts as quotes, settles them, and the model reads quote and comment', () =>
    Effect.gen(function* () {
      const dirs = yield* scratch
      const requests: Array<ModelRequest> = []
      yield* session(
        {
          home: dirs.home,
          turns: [
            request => {
              requests.push(request)
              return { text: ['Fair point.'] }
            },
          ],
        },
        Effect.gen(function* () {
          const kernel = yield* Kernel
          const thread = yield* kernel.invoke(threadsCreate, { title: 'Plan' })
          yield* kernel.invoke(annotationsAdd, { threadId: thread.id, text: 'We retry three times.', comment: 'Make it configurable', messageId: 'm7' })
          const added = yield* kernel.invoke(annotationsAdd, { threadId: thread.id, text: 'Ship on Friday' })
          const annotations = added.annotations.map(annotation => annotation.id)

          // Another participant's message carries none of this person's drafts, even naming their ids.
          const other = yield* kernel.invoke(messagesSend, { thread: thread.id, parts: [{ _tag: 'Text', text: 'hi' }], annotations }).pipe(as('bob'))
          assert.lengthOf(Quotes.of(other.parts), 0)

          const sent = yield* kernel.invoke(messagesSend, { thread: thread.id, parts: [{ _tag: 'Text', text: 'See my notes' }], annotations })
          assert.deepStrictEqual(Quotes.of(sent.parts), [
            { text: 'We retry three times.', comment: 'Make it configurable', messageId: 'm7' },
            { text: 'Ship on Friday', comment: '', messageId: '' },
          ])
          assert.lengthOf((yield* kernel.invoke(annotationsList, { threadId: thread.id })).annotations, 0, 'sent drafts are settled')
          const stored = (yield* kernel.invoke(messagesList, { thread: thread.id })).messages.find(message => message.id === sent.id)
          assert.lengthOf(Quotes.of(stored?.parts ?? []), 2, 'the quotes are stored with the message')

          yield* kernel.invoke(agentRun, { threadId: thread.id, wait: true })
          const prompt = JSON.stringify(requests[0]?.messages ?? [])
          assert.include(prompt, 'See my notes')
          assert.include(prompt, '> We retry three times.')
          assert.include(prompt, 'Comment: Make it configurable')
          assert.include(prompt, '> Ship on Friday')
        }),
      )
    }).pipe(Effect.provide(NodeServices.layer), Effect.scoped),
  )

  // Owner 2026-12-24: a selection over 4,000 characters was refused with the Schema's own text.
  it.live('a long passage and a long comment are kept whole, and reach the message and the model whole', () =>
    Effect.gen(function* () {
      const dirs = yield* scratch
      yield* session(
        { home: dirs.home, turns: [{ text: ['Read.'] }] },
        Effect.gen(function* () {
          const kernel = yield* Kernel
          const thread = yield* kernel.invoke(threadsCreate, { title: 'Long' })
          const text = `${'A line of a long plan. '.repeat(1_000)}the end of the passage`
          const comment = `${'What I think of it. '.repeat(400)}the end of the comment`
          // Through the encoded boundary, as the page sends it: that is where the length was refused.
          yield* kernel.invokeEncoded(annotationsAdd.id, { threadId: thread.id, text, comment: 'short', messageId: 'm1' })
          const [draft] = (yield* kernel.invoke(annotationsList, { threadId: thread.id })).annotations
          yield* kernel.invokeEncoded(annotationsUpdate.id, { threadId: thread.id, id: draft?.id ?? '', comment })
          const sent = yield* kernel.invoke(messagesSend, {
            thread: thread.id,
            parts: [{ _tag: 'Text', text: 'See my note' }],
            annotations: [draft?.id ?? ''],
          })
          assert.deepStrictEqual(Quotes.of(sent.parts), [{ text, comment, messageId: 'm1' }])
          const prompt = JSON.stringify(yield* kernel.invoke(agentContext, { threadId: thread.id }))
          assert.include(prompt, 'the end of the passage')
          assert.include(prompt, 'the end of the comment')
        }),
      )
    }).pipe(Effect.provide(NodeServices.layer), Effect.scoped),
  )

  // Owner 2026-12-24, 14:41: 4,001 characters is the first length that was refused; that night: "allow any size".
  it.live(
    'a passage of 4,001, one of 20,000 and one of 2,000,000 characters reach the message and the model from first to last character',
    () =>
      Effect.gen(function* () {
        const dirs = yield* scratch
        yield* session(
          { home: dirs.home, turns: [{ text: ['Read.'] }] },
          Effect.gen(function* () {
            const kernel = yield* Kernel
            const thread = yield* kernel.invoke(threadsCreate, { title: 'Exact' })
            const comment = `then same for these ${'y'.repeat(1_000_000)} to here`
            const passages = [4_001, 20_000, 2_000_000].map(length => {
              const [start, end] = [`<start ${String(length)}>`, `<end ${String(length)}>`]
              return `${start}${'x'.repeat(length - start.length - end.length)}${end}`
            })
            for (const text of passages) yield* kernel.invokeEncoded(annotationsAdd.id, { threadId: thread.id, text, comment, messageId: 'm1' })
            const drafts = (yield* kernel.invoke(annotationsList, { threadId: thread.id })).annotations
            const sent = yield* kernel.invoke(messagesSend, {
              thread: thread.id,
              parts: [{ _tag: 'Text', text: 'See my notes' }],
              annotations: drafts.map(draft => draft.id),
            })
            const quotes = Quotes.of(sent.parts)
            assert.lengthOf(quotes, passages.length)
            assert.isTrue(
              quotes.every((quote, at) => quote.text === passages[at] && quote.comment === comment),
              'each passage and its comment are whole in the message',
            )
            const prompt = JSON.stringify(yield* kernel.invoke(agentContext, { threadId: thread.id }))
            // Not `include`: a failure would print millions of characters.
            for (const text of [...passages, comment]) assert.isTrue(prompt.includes(text), `the model reads all ${String(text.length)} characters`)
          }),
        )
      }).pipe(Effect.provide(NodeServices.layer), Effect.scoped),
    // Several million characters go through the store, the message and the prompt: 8 s on a busy machine.
    30_000,
  )

  // Owner 2026-12-24: a message's error speaks to the person who sent it, not to whoever runs the database.
  it.live('a message, a queued one and a steered one whose annotations cannot be read say so plainly, with a next step', () =>
    Effect.gen(function* () {
      const dirs = yield* scratch
      yield* session(
        { home: dirs.home, turns: [], plugins: [draftsTableGone] },
        Effect.gen(function* () {
          const kernel = yield* Kernel
          const thread = yield* kernel.invoke(threadsCreate, { title: 'Broken' })
          const draft = (yield* kernel.invoke(annotationsAdd, { threadId: thread.id, text: 'Use a queue' })).annotations[0]
          assert(draft !== undefined)
          yield* kernel.invoke(fixtureDrop, {})
          const annotations = [draft.id]
          const refused = [
            yield* Effect.flip(kernel.invoke(messagesSend, { thread: thread.id, parts: [{ _tag: 'Text', text: 'See my note' }], annotations })),
            yield* Effect.flip(kernel.invoke(agentQueueAdd, { threadId: thread.id, text: 'See my note', annotations })),
            yield* Effect.flip(kernel.invoke(agentSteer, { runId: 'run-1', text: 'See my note', annotations })),
          ]
          assert.deepStrictEqual(
            refused.map(error => describeError(error)),
            ['attached', 'queued', 'sent'].map(
              verb => `the annotations could not be ${verb} — try again in a moment; the annotations are still in the composer`,
            ),
          )
        }),
      )
    }).pipe(Effect.provide(NodeServices.layer), Effect.scoped),
  )

  it.live('comments on code lines go out as one message to this thread, another thread or a new one, and the model reads file:line and the code', () =>
    Effect.gen(function* () {
      const dirs = yield* scratch
      yield* session(
        { home: dirs.home, turns: [{ text: ['On it.'] }, { text: ['Fixing.'] }] },
        Effect.gen(function* () {
          const kernel = yield* Kernel
          const review = yield* kernel.invoke(threadsCreate, { title: 'Upload retries' })
          const fixes = yield* kernel.invoke(threadsCreate, { title: 'Fixes' })
          const code = 'for (let attempt = 0; attempt < 3; attempt++) {\n  try {'
          const added = yield* kernel.invoke(annotationsAdd, {
            threadId: review.id,
            text: code,
            comment: 'Read the count from settings',
            path: 'src/upload.ts',
            startLine: 4,
            endLine: 5,
          })
          yield* kernel.invoke(annotationsAdd, {
            threadId: review.id,
            text: "console.warn('retrying', error)",
            comment: 'Name the attempt',
            path: 'src/upload.ts',
            startLine: 8,
          })
          assert.deepStrictEqual(
            added.annotations.map(annotation => [annotation.path, annotation.startLine, annotation.endLine]),
            [['src/upload.ts', 4, 5]],
          )

          const nothing = yield* Effect.flip(kernel.invoke(annotationsSend, { threadId: fixes.id }))
          assert.strictEqual(nothing._tag, 'AnnotationNotFound', 'a thread with no drafts has nothing to send')

          // To another thread: the drafts move there and go out as its next message; the review thread keeps none.
          const sent = yield* kernel.invoke(annotationsSend, { threadId: review.id, to: fixes.id })
          assert.strictEqual(sent.threadId, fixes.id)
          assert.lengthOf((yield* kernel.invoke(annotationsList, { threadId: review.id })).annotations, 0)
          const message = (yield* kernel.invoke(messagesList, { thread: fixes.id })).messages.find(each => each.id === sent.messageId)
          assert.deepStrictEqual(Quotes.of(message?.parts ?? []), [
            { text: code, comment: 'Read the count from settings', messageId: '', path: 'src/upload.ts', startLine: 4, endLine: 5 },
            { text: "console.warn('retrying', error)", comment: 'Name the attempt', messageId: '', path: 'src/upload.ts', startLine: 8, endLine: 8 },
          ])

          // Send started the turn there; it ends before the context is read, so the scratch home is idle at the end.
          yield* kernel.invoke(agentRun, { threadId: fixes.id, wait: true })
          const prompt = JSON.stringify(yield* kernel.invoke(agentContext, { threadId: fixes.id }))
          assert.include(prompt, 'src/upload.ts:4-5')
          assert.include(prompt, 'for (let attempt = 0; attempt < 3; attempt++)')
          assert.include(prompt, 'Comment: Read the count from settings')
          assert.include(prompt, 'src/upload.ts:8')

          // To a new thread: it is created in the same project, titled after what the comments are on.
          yield* kernel.invoke(annotationsAdd, { threadId: review.id, text: 'throw', comment: 'Say why', path: 'src/upload.ts', startLine: 12 })
          const fresh = yield* kernel.invoke(annotationsSend, { threadId: review.id, to: 'new', text: 'Please fix' })
          // Its turn started with the send; wait for it so the scratch home is idle when the test ends.
          yield* kernel.invoke(agentRun, { threadId: fresh.threadId, wait: true })
          assert.notInclude([review.id, fixes.id], fresh.threadId)
          assert.strictEqual((yield* kernel.invoke(threadsGet, { thread: fresh.threadId })).title, 'Comments on src/upload.ts')
          const posted = (yield* kernel.invoke(messagesList, { thread: fresh.threadId })).messages[0]
          assert.deepStrictEqual(
            posted?.parts.map(part => part._tag),
            ['Text', 'Extension'],
          )
        }),
      )
    }).pipe(Effect.provide(NodeServices.layer), Effect.scoped),
  )

  // Owner 2026-12-18: an agent's `notre ops run messages.send` ran as the owner and posted the owner's drafts, 3 times.
  it.live('a message carries only the drafts it lists: none when it lists none, never an unlisted one', () =>
    Effect.gen(function* () {
      const dirs = yield* scratch
      yield* session(
        { home: dirs.home, turns: [] },
        Effect.gen(function* () {
          const kernel = yield* Kernel
          const thread = yield* kernel.invoke(threadsCreate, { title: 'Explicit' })
          const first = yield* kernel.invoke(annotationsAdd, { threadId: thread.id, text: 'Use a queue' })
          const both = yield* kernel.invoke(annotationsAdd, { threadId: thread.id, text: 'Ship on Friday' })
          const drafts = () => Effect.map(kernel.invoke(annotationsList, { threadId: thread.id }), found => found.annotations.map(each => each.text))

          const unlisted = yield* kernel.invoke(messagesSend, { thread: thread.id, parts: [{ _tag: 'Text', text: 'status: done' }] })
          assert.lengthOf(Quotes.of(unlisted.parts), 0, 'a send that lists no draft carries none')
          assert.deepStrictEqual(yield* drafts(), ['Use a queue', 'Ship on Friday'], 'the drafts wait for the composer')

          const one = yield* kernel.invoke(messagesSend, {
            thread: thread.id,
            parts: [{ _tag: 'Text', text: 'the first' }],
            annotations: [first.annotations[0]?.id ?? '', 'no-such-draft'],
          })
          assert.deepStrictEqual(
            Quotes.of(one.parts).map(quote => quote.text),
            ['Use a queue'],
          )
          assert.deepStrictEqual(yield* drafts(), ['Ship on Friday'], 'only the listed draft is settled')
          assert.lengthOf(both.annotations, 2)
        }),
      )
    }).pipe(Effect.provide(NodeServices.layer), Effect.scoped),
  )

  it.live('a message with no words sends the drafts alone, and with no drafts it is still refused', () =>
    Effect.gen(function* () {
      const dirs = yield* scratch
      yield* session(
        { home: dirs.home, turns: [] },
        Effect.gen(function* () {
          const kernel = yield* Kernel
          const thread = yield* kernel.invoke(threadsCreate, { title: 'Quotes only' })
          // Through the encoded boundary, as the web composer and the CLI send it.
          const empty = yield* Effect.flip(kernel.invokeEncoded(messagesSend.id, { thread: thread.id, parts: [] }))
          assert.strictEqual(empty._tag, 'InvalidInput', 'nothing to send is refused')

          const added = yield* kernel.invoke(annotationsAdd, { threadId: thread.id, text: 'Ship on Friday', comment: 'Too soon?' })
          const annotations = added.annotations.map(annotation => annotation.id)
          const sent = Schema.decodeUnknownSync(Message)(yield* kernel.invokeEncoded(messagesSend.id, { thread: thread.id, parts: [], annotations }))
          assert.deepStrictEqual(sent.parts, [{ _tag: 'Extension', kind: 'quote', data: { text: 'Ship on Friday', comment: 'Too soon?', messageId: '' } }])
          assert.lengthOf((yield* kernel.invoke(annotationsList, { threadId: thread.id })).annotations, 0, 'sent drafts are settled')
        }),
      )
    }).pipe(Effect.provide(NodeServices.layer), Effect.scoped),
  )

  it.live('the watch sends the drafts, every change and each reveal, to their owner only', () =>
    Effect.gen(function* () {
      const dirs = yield* scratch
      yield* session(
        { home: dirs.home, turns: [] },
        Effect.gen(function* () {
          const kernel = yield* Kernel
          const thread = yield* kernel.invoke(threadsCreate, { title: 'Watch' })
          const queue = yield* Queue.unbounded<AnnotationEvent>()
          yield* kernel.stream(annotationsWatch, { threadId: thread.id }).pipe(
            Stream.runForEach(event => Queue.offer(queue, event)),
            Effect.forkScoped,
          )
          // The first answer is the drafts now: the watch is subscribed before it sends it.
          const seen: Array<AnnotationEvent> = [yield* Queue.take(queue)]
          // Bob's draft on the same thread is not alice's watch's business.
          yield* kernel.invoke(annotationsAdd, { threadId: thread.id, text: 'bob only' }).pipe(as('bob'))
          const added = yield* kernel.invoke(annotationsAdd, { threadId: thread.id, text: 'a passage' })
          yield* kernel.invoke(annotationsReveal, { threadId: thread.id, id: added.annotations[0]?.id ?? '' })
          seen.push(yield* Queue.take(queue), yield* Queue.take(queue))
          assert.deepStrictEqual(
            seen.map(event => (event._tag === 'Drafts' ? `drafts ${String(event.annotations.length)}` : `reveal ${event.annotation.text}`)),
            ['drafts 0', 'drafts 1', 'reveal a passage'],
          )
        }).pipe(Effect.scoped),
      )
    }).pipe(Effect.provide(NodeServices.layer), Effect.scoped),
  )

  // Two runtimes boot on one home, the second while the first follows the same file: above the 2 s default.
  it.live(
    'an open watch sees the drafts and reveals another process writes on the same home',
    () =>
      Effect.gen(function* () {
        const dirs = yield* scratch
        yield* session(
          { home: dirs.home, turns: [] },
          Effect.gen(function* () {
            const kernel = yield* Kernel
            const thread = yield* kernel.invoke(threadsCreate, { title: 'Across' })
            const queue = yield* Queue.unbounded<AnnotationEvent>()
            yield* kernel.stream(annotationsWatch, { threadId: thread.id }).pipe(
              Stream.runForEach(event => Queue.offer(queue, event)),
              Effect.forkScoped,
            )
            const seen: Array<AnnotationEvent> = [yield* Queue.take(queue)]
            // The CLI's `notre annotations add` and `reveal`: another runtime on the same home.
            yield* session(
              { home: dirs.home, turns: [] },
              Effect.gen(function* () {
                const other = yield* Kernel
                yield* other.invoke(annotationsAdd, { threadId: thread.id, text: 'bob only' }).pipe(as('bob'))
                const added = yield* other.invoke(annotationsAdd, { threadId: thread.id, text: 'from the CLI' })
                yield* other.invoke(annotationsReveal, { threadId: thread.id, id: added.annotations[0]?.id ?? '' })
              }),
            )
            seen.push(yield* Queue.take(queue), yield* Queue.take(queue))
            assert.deepStrictEqual(
              seen.map(event => (event._tag === 'Drafts' ? `drafts ${String(event.annotations.length)}` : `reveal ${event.annotation.text}`)),
              ['drafts 0', 'drafts 1', 'reveal from the CLI'],
            )
          }).pipe(Effect.scoped),
        )
      }).pipe(Effect.provide(NodeServices.layer), Effect.scoped),
    20_000,
  )

  it.live('a message queued while a turn runs takes the drafts with it, gives them back when it is taken out, and posts them once', () =>
    Effect.gen(function* () {
      const dirs = yield* scratch
      const gates = { reached: yield* Deferred.make<void>(), release: yield* Deferred.make<void>() }
      yield* session(
        {
          home: dirs.home,
          turns: [{ toolCalls: [{ name: 'fixture_wait', params: {} }] }, { text: ['first done'] }, { text: ['read them'] }],
          plugins: [gate(gates)],
          tools: ['fixture.wait'],
        },
        Effect.gen(function* () {
          const kernel = yield* Kernel
          const thread = yield* kernel.invoke(threadsCreate, { title: 'Queue' })
          yield* kernel.invoke(messagesSend, { thread: thread.id, parts: [{ _tag: 'Text', text: 'first' }] })
          yield* kernel.invoke(agentRun, { threadId: thread.id })
          yield* Deferred.await(gates.reached)
          yield* kernel.invoke(annotationsAdd, { threadId: thread.id, text: 'Use a queue', comment: 'why not a lock?' })
          yield* kernel.invoke(annotationsAdd, { threadId: thread.id, text: 'Ship on Friday' })
          const drafts = () => Effect.map(kernel.invoke(annotationsList, { threadId: thread.id }), found => found.annotations.map(each => each.text))

          // Owner 2026-12-11: the queue row showed the words while the composer kept the 4 annotations. One truth: the row.
          const listed = () => Effect.map(kernel.invoke(annotationsList, { threadId: thread.id }), found => found.annotations.map(each => each.id))
          const unlisted = yield* kernel.invoke(agentQueueAdd, { threadId: thread.id, text: 'an agent queues this' })
          assert.lengthOf(Quotes.of(unlisted.queued.attachments), 0, 'a queued message that lists no draft carries none')
          yield* kernel.invoke(agentQueueRemove, { threadId: thread.id, id: unlisted.queued.id })
          const queued = yield* kernel.invoke(agentQueueAdd, { threadId: thread.id, text: 'look at these', annotations: yield* listed() })
          assert.deepStrictEqual(
            Quotes.of(queued.queued?.attachments ?? []).map(quote => quote.text),
            ['Use a queue', 'Ship on Friday'],
          )
          assert.deepStrictEqual(yield* drafts(), [], 'the composer has none left once the queue answered')
          // Taken out (Remove, or Edit back into the composer): the drafts come back.
          yield* kernel.invoke(agentQueueRemove, { threadId: thread.id, id: queued.queued?.id ?? '' })
          assert.deepStrictEqual(yield* drafts(), ['Use a queue', 'Ship on Friday'])
          const again = yield* kernel.invoke(agentQueueAdd, { threadId: thread.id, text: 'look at these', annotations: yield* listed() })
          assert.lengthOf(Quotes.of(again.queued?.attachments ?? []), 2)

          // The queued message's turn answers once the running one completed.
          const answered = yield* Effect.forkChild(
            kernel.stream(messagesWatch, { thread: thread.id }).pipe(
              Stream.flatMap(event => Stream.fromIterable(event._tag === 'Delta' ? [event.message] : event.messages)),
              Stream.filter(message => message.parts.some(part => part._tag === 'Text' && part.text === 'read them')),
              Stream.runHead,
            ),
            { startImmediately: true },
          )
          yield* Deferred.succeed(gates.release, undefined)
          yield* Fiber.join(answered)
          const posted = (yield* kernel.invoke(messagesList, { thread: thread.id })).messages.find(message =>
            message.parts.some(part => part._tag === 'Text' && part.text === 'look at these'),
          )
          assert.deepStrictEqual(
            Quotes.of(posted?.parts ?? []).map(quote => quote.text),
            ['Use a queue', 'Ship on Friday'],
            'posted once each: the queue carried them, the send adds no second copy',
          )
          assert.deepStrictEqual(yield* drafts(), [])
        }),
      )
    }).pipe(Effect.provide(NodeServices.layer), Effect.scoped),
  )

  // Owner 2026-12-24: a message sent into a running turn left without its annotations, which stayed in the composer.
  it.live('a message steered into the running turn takes the drafts it lists, and only those', () =>
    Effect.gen(function* () {
      const dirs = yield* scratch
      const gates = { reached: yield* Deferred.make<void>(), release: yield* Deferred.make<void>() }
      yield* session(
        {
          home: dirs.home,
          turns: [{ toolCalls: [{ name: 'fixture_wait', params: {} }] }, { text: ['read them'] }],
          plugins: [gate(gates)],
          tools: ['fixture.wait'],
        },
        Effect.gen(function* () {
          const kernel = yield* Kernel
          const thread = yield* kernel.invoke(threadsCreate, { title: 'Steer' })
          yield* kernel.invoke(messagesSend, { thread: thread.id, parts: [{ _tag: 'Text', text: 'first' }] })
          const run = yield* kernel.invoke(agentRun, { threadId: thread.id })
          yield* Deferred.await(gates.reached)
          const { annotations } = yield* Effect.andThen(
            kernel.invoke(annotationsAdd, { threadId: thread.id, text: 'Use a queue', comment: 'why not a lock?' }),
            kernel.invoke(annotationsAdd, { threadId: thread.id, text: 'Ship on Friday' }),
          )
          const quoted = (text: string) =>
            Effect.map(kernel.invoke(messagesList, { thread: thread.id }), found =>
              Quotes.of(found.messages.find(message => message.parts.some(part => part._tag === 'Text' && part.text === text))?.parts ?? []).map(
                quote => quote.text,
              ),
            )
          const left = () => Effect.map(kernel.invoke(annotationsList, { threadId: thread.id }), found => found.annotations.map(each => each.text))

          yield* kernel.invoke(agentSteer, { runId: run.runId, text: 'an agent steers this' })
          assert.deepStrictEqual(yield* quoted('an agent steers this'), [], 'a steer that lists no draft carries none')
          assert.lengthOf(yield* left(), 2)
          yield* kernel.invoke(agentSteer, { runId: run.runId, text: 'look at this', annotations: [annotations[0]?.id ?? ''] })
          assert.deepStrictEqual(yield* quoted('look at this'), ['Use a queue'])
          assert.deepStrictEqual(yield* left(), ['Ship on Friday'])
          yield* Deferred.succeed(gates.release, undefined)
        }),
      )
    }).pipe(Effect.provide(NodeServices.layer), Effect.scoped),
  )
})

const fixtureWait = defineOperation({
  id: 'fixture.wait',
  kind: 'query',
  description: 'Waits until the test releases it.',
  input: Schema.Struct({}),
  output: Schema.Struct({ waited: Schema.Boolean }),
})

/** A tool the first turn calls and waits on: the turn runs until the test releases it. */
const gate = (gates: { readonly reached: Deferred.Deferred<void>; readonly release: Deferred.Deferred<void> }) =>
  definePlugin({
    id: 'fixture-gate',
    version: '1.0.0',
    operations: [fixtureWait],
    setup: Effect.succeed([
      contribute(fixtureWait).impl({
        name: 'gate',
        run: () => Effect.as(Effect.andThen(Deferred.succeed(gates.reached, undefined), Deferred.await(gates.release)), { waited: true }),
      }),
    ]),
  })

const fixtureDrop = defineOperation({
  id: 'fixture.dropDrafts',
  kind: 'mutation',
  description: 'Drops the drafts table, as a damaged database would lose it.',
  input: Schema.Struct({}),
  output: Schema.Struct({}),
})

const draftsTableGone = definePlugin({
  id: 'fixture-drop',
  version: '1.0.0',
  operations: [fixtureDrop],
  setup: Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient

    return [contribute(fixtureDrop).impl({ name: 'drop', run: () => sql`DROP TABLE annotation_drafts`.pipe(Effect.orDie, Effect.as({})) })]
  }),
})
