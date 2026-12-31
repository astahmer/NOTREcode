import * as NodeServices from '@effect/platform-node/NodeServices'
import { assert, describe, it } from '@effect/vitest'
import { Kernel, type KernelShape } from '@notrecode/kernel/kernel-service'
import { definePlugin } from '@notrecode/kernel/plugin'
import { threadsArchive, threadsCreate } from '@notrecode/threads/contracts'
import { Deferred, Effect, Schema } from 'effect'
import { SqlClient } from 'effect/sql'
import { withInvocation } from '@notrecode/kernel/invocation'
import { agent } from '@notrecode/kernel-test/invocation'
import { agentThreadRoute } from '../src/contracts.ts'
import { QuestionAnswers } from '../src/question-answers.ts'
import {
  PictureSizes,
  questionsAnswer,
  questionsAsk,
  questionsGet,
  questionsMark,
  questionsReplacePicture,
  questionsReviewed,
  questionsSendReview,
  questionsWithdraw,
} from '../src/question-contracts.ts'
import { scratch, session } from './harness.ts'

const Stored = Schema.decodeUnknownEffect(Schema.Struct({ id: Schema.String }))
const Listed = Schema.decodeUnknownEffect(
  Schema.Struct({ items: Schema.Array(Schema.Struct({ id: Schema.String, removable: Schema.Boolean, blocker: Schema.NullOr(Schema.String) })) }),
)
const Removed = Schema.decodeUnknownEffect(Schema.Struct({ outcomes: Schema.Array(Schema.Struct({ removed: Schema.Boolean })) }))
const picture = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg=='

/** A stored picture of its own: the store reads the type from the first bytes, so what follows them tells two apart. */
const shot = (kernel: KernelShape, name: string, holder?: string) =>
  Effect.flatMap(
    kernel.invokeEncoded('artifacts.put', {
      base64: btoa(`${atob(picture)}${name}`),
      name: `${name}.png`,
      ...(holder === undefined ? {} : { holder }),
    }),
    Stored,
  )

/** One change's answer as the window gives it: about the pictures it shows, on top of the answer it shows. */
const mark = (kernel: KernelShape, id: string, change: number, answer: { readonly verdict: 'good' | 'change'; readonly words?: string }) =>
  Effect.flatMap(kernel.invoke(questionsGet, { id }), question => {
    const shown = question.review?.changes[change]
    return kernel.invoke(questionsMark, {
      id,
      change,
      verdict: answer.verdict,
      words: answer.words ?? '',
      after: shown?.after ?? '',
      before: shown?.before ?? null,
      seen: shown?.mark?.at ?? null,
    })
  })

const send = (kernel: KernelShape, id: string, comment?: string) =>
  Effect.flatMap(kernel.invoke(questionsGet, { id }), question =>
    kernel.invoke(questionsSendReview, {
      id,
      seen: question.review?.changes.map(change => change.mark?.at ?? null) ?? [],
      ...(comment === undefined ? {} : { comment }),
    }),
  )

/** An open review of `count` changes, each a picture before and after. */
const reviewOf = Effect.fn('test review')(function* (kernel: KernelShape, count: number) {
  const thread = yield* kernel.invoke(threadsCreate, { title: 'New header' })
  const changes = yield* Effect.forEach(
    Array.from({ length: count }, (_, index) => String(index)),
    name =>
      Effect.gen(function* () {
        const before = yield* shot(kernel, `before-${name}`)
        const after = yield* shot(kernel, `after-${name}`)

        return { title: `Change ${name}`, before: before.id, after: after.id }
      }),
  )
  const asked = yield* kernel.invoke(questionsAsk, { questions: [{ question: 'Good?', review: { changes } }], threadId: thread.id })

  return { id: asked.questionId, changes }
})

/** A review one agent asked from its own thread, the way every thread of that program calls: under the same name. */
const agentReview = Effect.fn('test agent review')(function* (kernel: KernelShape) {
  const thread = yield* kernel.invoke(threadsCreate, { title: 'New header' })
  const elsewhere = yield* kernel.invoke(threadsCreate, { title: 'Another thread' })
  const program = (threadId: string) => agent('mcp:program', { scope: { thread: threadId }, correlationId: 'program' })
  const before = yield* shot(kernel, 'before')
  const after = yield* shot(kernel, 'after')
  const fresh = yield* shot(kernel, 'fresh')
  const review = { changes: [{ title: 'Header', before: before.id, after: after.id }] }
  const asked = yield* kernel
    .invoke(questionsAsk, { questions: [{ question: 'Good?', review }], threadId: thread.id, wait: false })
    .pipe(withInvocation(program(thread.id)))
  const replace = kernel.invoke(questionsReplacePicture, { id: asked.questionId, change: 0, after: fresh.id, why: 'cut off' })
  const shown = Effect.map(kernel.invoke(questionsGet, { id: asked.questionId }), found => found.review?.changes[0]?.after)

  return {
    id: asked.questionId,
    after: after.id,
    fresh: fresh.id,
    shown,
    own: replace.pipe(withInvocation(program(thread.id))),
    elsewhere: replace.pipe(withInvocation(program(elsewhere.id))),
  }
})

const remove = (kernel: KernelShape, id: string) => kernel.invokeEncoded('artifacts.remove', { id, confirm: true })

/** Waits until `check` holds on a fresh read: the sweep writes from its own fiber. */
const eventually = <A, E, R>(read: Effect.Effect<A, E, R>, check: (value: A) => boolean) =>
  Effect.gen(function* () {
    // oxlint-disable-next-line effect-antislop/no-sequential-effect-yield-in-loop -- polls another fiber's writes, yielding between reads
    while (true) {
      const value = yield* read
      if (check(value)) return value
      yield* Effect.yieldNow
    }
  })

/** A sweep passed: a plain question asked after the review in the same thread was withdrawn or timed out by it. */
const swept = (kernel: KernelShape, threadId: string, archive: boolean) =>
  Effect.gen(function* () {
    const plain = yield* kernel.invoke(questionsAsk, {
      questions: [{ question: 'Which cache?', options: [{ label: 'Redis', recommended: true }] }],
      threadId,
      timeoutSeconds: 1,
      wait: false,
    })
    if (archive) yield* kernel.invoke(threadsArchive, { thread: threadId })
    yield* eventually(kernel.invoke(questionsGet, { id: plain.questionId }), found => found.status !== 'open')
  })

const withRuntime = <A, E>(use: (sql: SqlClient.SqlClient) => Effect.Effect<A, E, Kernel>) =>
  Effect.gen(function* () {
    const dirs = yield* scratch
    const opened = yield* Deferred.make<SqlClient.SqlClient>()
    const database = definePlugin({
      id: 'fixture-database',
      version: '1.0.0',
      setup: Effect.gen(function* () {
        yield* Deferred.succeed(opened, yield* SqlClient.SqlClient)

        return []
      }),
    })

    return yield* session(
      {
        home: dirs.home,
        workspace: dirs.workspace,
        turns: [],
        config: true,
        agentLoop: { questions: { pollMillis: 10, sweepMillis: 20 } },
        plugins: [database],
      },
      Effect.flatMap(Deferred.await(opened), use),
    )
  }).pipe(Effect.scoped, Effect.provide(NodeServices.layer))

// Owner 2026-12-24: no picture meant for a look goes before a person looked. The store and the questions are the real plugins.
describe('a visual review', () => {
  it.live('keeps its pictures from being deleted while it is open, and names itself', () =>
    withRuntime(() =>
      Effect.gen(function* () {
        const kernel = yield* Kernel
        const thread = yield* kernel.invoke(threadsCreate, { title: 'New header' })
        const before = yield* shot(kernel, 'before')
        const after = yield* shot(kernel, 'after')
        const asked = yield* kernel.invoke(questionsAsk, {
          questions: [{ question: 'Is the new header good?', review: { changes: [{ title: 'Header', before: before.id, after: `artifact:${after.id}` }] } }],
          threadId: thread.id,
        })
        assert.strictEqual(asked.status, 'open', 'no call waits on a review')
        const review = yield* kernel.invoke(questionsGet, { id: asked.questionId })
        assert.deepStrictEqual(
          review.options.map(option => option.label),
          ['Good', 'Change this', 'Later'],
        )

        for (const id of [before.id, after.id]) {
          const refused = yield* Effect.flip(remove(kernel, id))
          assert.include(JSON.stringify(refused), asked.questionId, 'the refusal says which review')
        }

        const later = yield* kernel.invoke(questionsAnswer, { id: asked.questionId, selected: ['Later'] })
        assert.strictEqual(later.status, 'open')
        yield* Effect.flip(remove(kernel, after.id))
        assert.deepStrictEqual((yield* kernel.invoke(questionsReviewed, { ids: [before.id, after.id] })).reviewed, [])

        assert.include(JSON.stringify(yield* Effect.flip(kernel.invoke(questionsAnswer, { id: asked.questionId, selected: ['Good'] }))), 'change by change')
        yield* mark(kernel, asked.questionId, 0, { verdict: 'change', words: 'less padding' })
        const answered = yield* send(kernel, asked.questionId)
        assert.deepNestedInclude(answered, { status: 'answered', 'answer.selected': ['Change this'], 'answer.custom': '1. Header: less padding' })
        assert.deepStrictEqual(
          (yield* kernel.invoke(questionsReviewed, { ids: [before.id, after.id] })).reviewed.map(file => file.id),
          [before.id, after.id],
        )
        yield* remove(kernel, after.id)
      }),
    ),
  )

  it.live('stays open when its thread is archived', () =>
    withRuntime(() =>
      Effect.gen(function* () {
        const kernel = yield* Kernel
        const thread = yield* kernel.invoke(threadsCreate, { title: 'New header' })
        const shown = yield* shot(kernel, 'archived')
        const asked = yield* kernel.invoke(questionsAsk, {
          questions: [{ question: 'Good?', review: { changes: [{ title: 'Header', after: shown.id }] } }],
          threadId: thread.id,
        })
        yield* swept(kernel, thread.id, true)
        assert.strictEqual((yield* kernel.invoke(questionsGet, { id: asked.questionId })).status, 'open')
        yield* Effect.flip(remove(kernel, shown.id))
      }),
    ),
  )

  it.live('has no deadline by default and an explicit timeout never approves a review', () =>
    withRuntime(() =>
      Effect.gen(function* () {
        const kernel = yield* Kernel
        const thread = yield* kernel.invoke(threadsCreate, { title: 'New header' })
        const shown = yield* shot(kernel, 'timeout')
        const kept = yield* kernel.invoke(questionsAsk, {
          questions: [{ question: 'Keep?', review: { changes: [{ title: 'Footer', after: shown.id }] } }],
          threadId: thread.id,
          wait: true,
        })
        const asked = yield* kernel.invoke(questionsAsk, {
          questions: [{ question: 'Good?', review: { changes: [{ title: 'Header', after: shown.id }] } }],
          threadId: thread.id,
          timeoutSeconds: 1,
        })
        yield* swept(kernel, thread.id, false)
        const pending = yield* kernel.invoke(questionsGet, { id: kept.questionId })
        assert.isNull(pending.expiresAt)
        assert.strictEqual(pending.status, 'open')
        assert.strictEqual((yield* kernel.invoke(questionsGet, { id: asked.questionId })).status, 'expired')
        assert.deepStrictEqual((yield* kernel.invoke(questionsReviewed, { ids: [shown.id] })).reviewed, [])
      }),
    ),
  )

  it.live('withdrawn, its files count as not looked at and no clean-up takes them, but deleting one by its id works', () =>
    withRuntime(() =>
      Effect.gen(function* () {
        const kernel = yield* Kernel
        const thread = yield* kernel.invoke(threadsCreate, { title: 'New header' })
        // Its own lifetime is over at once, so only a holder keeps it.
        const shown = yield* shot(kernel, 'withdrawn', 'fixture:maker')
        const asked = yield* kernel.invoke(questionsAsk, {
          questions: [{ question: 'Good?', review: { changes: [{ title: 'Header', after: shown.id }] } }],
          threadId: thread.id,
        })
        yield* kernel.invokeEncoded('artifacts.release', { holder: 'fixture:maker', confirm: true })
        yield* kernel.invoke(questionsWithdraw, { id: asked.questionId })
        assert.deepStrictEqual((yield* kernel.invoke(questionsReviewed, { ids: [shown.id] })).reviewed, [])
        yield* kernel.invokeEncoded('artifacts.prune', { confirm: true })
        yield* remove(kernel, shown.id)
      }),
    ),
  )

  it.live('frees its pictures for the clean-up only once a person sent it and the waiting days have passed', () =>
    withRuntime(() =>
      Effect.gen(function* () {
        const kernel = yield* Kernel
        const thread = yield* kernel.invoke(threadsCreate, { title: 'New header' })
        // Their own lifetime is over at once: only the review and the rule about pictures keep them.
        const shown = yield* shot(kernel, 'shown', 'fixture:maker')
        const unasked = yield* shot(kernel, 'unasked', 'fixture:maker')
        const asked = yield* kernel.invoke(questionsAsk, {
          questions: [{ question: 'Good?', review: { changes: [{ title: 'Header', after: shown.id }] } }],
          threadId: thread.id,
        })
        yield* kernel.invokeEncoded('artifacts.release', { holder: 'fixture:maker', confirm: true })
        const row = (id: string, olderThanDays: number) =>
          kernel.invokeEncoded('leftovers.list', { kinds: ['artifact'], olderThanDays }).pipe(
            Effect.flatMap(Listed),
            Effect.map(list => list.items.find(item => item.id === `artifact:${id}`)),
          )
        const clean = (id: string, olderThanDays: number) =>
          Effect.map(
            Effect.flatMap(kernel.invokeEncoded('leftovers.remove', { ids: [`artifact:${id}`], olderThanDays, confirm: true }), Removed),
            receipt => receipt.outcomes[0]?.removed,
          )

        assert.isUndefined(yield* row(shown.id, 0), 'an open review holds it')
        yield* mark(kernel, asked.questionId, 0, { verdict: 'change' })
        assert.isFalse(yield* clean(shown.id, 0), 'an answer not sent yet frees nothing')

        yield* send(kernel, asked.questionId)
        const waiting = yield* eventually(row(shown.id, 7), found => found !== undefined)
        assert.isFalse(waiting?.removable)
        assert.include(waiting?.blocker ?? '', '7 days after')
        assert.isFalse(yield* clean(shown.id, 7), 'the agent still works from it')
        yield* kernel.invokeEncoded('artifacts.prune', { confirm: true })
        assert.isFalse((yield* row(unasked.id, 0))?.removable, 'a picture in no review stays')

        assert.isTrue(yield* clean(shown.id, 0))
        assert.isFalse(yield* clean(unasked.id, 0))
      }),
    ),
  )

  it.live('whose record cannot be read counts as not looked at, and does not hide another one', () =>
    withRuntime(sql =>
      Effect.gen(function* () {
        const kernel = yield* Kernel
        const thread = yield* kernel.invoke(threadsCreate, { title: 'New header' })
        const good = (name: string) =>
          Effect.gen(function* () {
            const shown = yield* shot(kernel, name)
            const asked = yield* kernel.invoke(questionsAsk, {
              questions: [{ question: `${name}?`, review: { changes: [{ title: 'Header', after: shown.id }] } }],
              threadId: thread.id,
            })
            yield* mark(kernel, asked.questionId, 0, { verdict: 'good' })
            yield* send(kernel, asked.questionId)

            return { shown: shown.id, question: asked.questionId }
          })
        const broken = yield* good('broken')
        const fine = yield* good('fine')
        yield* sql`UPDATE inbox_questions SET question = replace(question, '"createdAt":', '"createdWhen":') WHERE id = ${broken.question}`
        assert.deepStrictEqual(
          (yield* kernel.invoke(questionsReviewed, { ids: [broken.shown, fine.shown] })).reviewed.map(file => file.id),
          [fine.shown],
        )
      }),
    ),
  )

  it.live('is refused when it could not show a picture, and then holds nothing', () =>
    withRuntime(() =>
      Effect.gen(function* () {
        const kernel = yield* Kernel
        const thread = yield* kernel.invoke(threadsCreate, { title: 'New header' })
        const shown = yield* shot(kernel, 'kept')
        const text = yield* Effect.flatMap(kernel.invokeEncoded('artifacts.put', { text: 'not a picture', name: 'note.txt' }), Stored)
        const ask = (after: string) =>
          kernel.invoke(questionsAsk, {
            questions: [{ question: 'Good?', review: { changes: [{ title: 'Header', before: shown.id, after }] } }],
            threadId: thread.id,
          })

        assert.include(JSON.stringify(yield* Effect.flip(ask(text.id))), 'not a picture')
        assert.include(JSON.stringify(yield* Effect.flip(ask('nowhere'))), 'QuestionRefused')
        yield* remove(kernel, shown.id)
      }),
    ),
  )

  it.live('keeps every answer as it is given, also of two windows, and never writes one over another', () =>
    withRuntime(() =>
      Effect.gen(function* () {
        const kernel = yield* Kernel
        const { id, changes } = yield* reviewOf(kernel, 2)
        const shown = (index: number) => ({ id, change: index, after: changes[index]?.after ?? '', before: changes[index]?.before ?? null, words: '' })
        // Both windows opened before any answer, so both saw none.
        yield* kernel.invoke(questionsMark, { ...shown(0), verdict: 'good', seen: null })
        yield* kernel.invoke(questionsMark, { ...shown(1), verdict: 'change', words: 'More room', seen: null })
        const crossed = yield* Effect.flip(kernel.invoke(questionsMark, { ...shown(0), verdict: 'change', words: 'No', seen: null }))
        assert.include(JSON.stringify(crossed), 'another window saved a different answer')
        const stored = (yield* kernel.invoke(questionsGet, { id })).review?.changes ?? []
        assert.deepStrictEqual(
          stored.map(change => [change.mark?.verdict, change.mark?.words]),
          [
            ['good', ''],
            ['change', 'More room'],
          ],
        )
        // Sent from a window that shows an older answer: nothing goes out.
        const seen = stored.map(change => change.mark?.at ?? null)
        yield* mark(kernel, id, 0, { verdict: 'change' })
        assert.include(JSON.stringify(yield* Effect.flip(kernel.invoke(questionsSendReview, { id, seen }))), 'another window changed an answer')
        const sent = yield* send(kernel, id)
        assert.strictEqual(sent.answer?.custom, '1. Change 0: change this (no words given)\n2. Change 1: More room')
      }),
    ),
  )

  it.live('is sent only once every change has an answer', () =>
    withRuntime(() =>
      Effect.gen(function* () {
        const kernel = yield* Kernel
        const { id } = yield* reviewOf(kernel, 3)
        yield* mark(kernel, id, 1, { verdict: 'good' })
        assert.include(JSON.stringify(yield* Effect.flip(send(kernel, id))), '2 of 3 changes have no answer yet')
        assert.strictEqual((yield* kernel.invoke(questionsGet, { id })).status, 'open')
      }),
    ),
  )

  it.live('takes one comment for the whole of it, on a line of its own: all Good stays Good', () =>
    withRuntime(() =>
      Effect.gen(function* () {
        const kernel = yield* Kernel
        const sentWith = Effect.fn('send with a comment')(function* (second: 'good' | 'change', comment?: string) {
          const { id } = yield* reviewOf(kernel, 2)
          yield* mark(kernel, id, 0, { verdict: 'good' })
          yield* mark(kernel, id, 1, { verdict: second, words: 'More room' })
          yield* send(kernel, id, comment)
          const { answer, review } = yield* kernel.invoke(questionsGet, { id })

          return { selected: answer?.selected, custom: answer?.custom, comment: review?.comment }
        })
        const line = 'Comment on the whole visual review: Does it work offline too?'
        const comment = 'Does it work offline too?'
        assert.deepStrictEqual(yield* sentWith('good', `  ${comment}\n`), { selected: ['Good'], custom: line, comment })
        assert.deepStrictEqual(yield* sentWith('change', comment), { selected: ['Change this'], custom: `2. Change 1: More room\n${line}`, comment })
        // Nothing written, or only spaces: no line and no field.
        for (const nothing of [undefined, '  \n'])
          assert.deepStrictEqual(yield* sentWith('good', nothing), { selected: ['Good'], custom: null, comment: undefined })
      }),
    ),
  )

  it.live('is refused as a whole with words, from the first picture, and what was answered goes with it', () =>
    withRuntime(() =>
      Effect.gen(function* () {
        const kernel = yield* Kernel
        const { id } = yield* reviewOf(kernel, 3)
        const refuse = (review: string, comment?: string) =>
          kernel.invoke(questionsSendReview, { id: review, seen: [], refuse: true, ...(comment === undefined ? {} : { comment }) })
        for (const nothing of [undefined, '  \n']) assert.include(JSON.stringify(yield* Effect.flip(refuse(id, nothing))), 'refused with words')
        const caller = agent('agent:coder', { scope: {}, correlationId: 'refuse' })
        assert.include(JSON.stringify(yield* Effect.flip(refuse(id, 'just no').pipe(withInvocation(caller)))), 'a person’s decision')
        assert.strictEqual((yield* kernel.invoke(questionsGet, { id })).status, 'open')

        yield* refuse(id, ' just no ')
        const bare = yield* kernel.invoke(questionsGet, { id })
        assert.deepNestedInclude(bare, { status: 'answered', 'answer.selected': ['Refused'], 'answer.custom': 'just no' })
        assert.deepNestedInclude(bare, { 'review.refused': true, 'review.comment': 'just no' })
        assert.include(QuestionAnswers.text([QuestionAnswers.of(bare)]), ': Refused: just no.')

        const half = yield* reviewOf(kernel, 3)
        yield* mark(kernel, half.id, 0, { verdict: 'good' })
        yield* mark(kernel, half.id, 1, { verdict: 'change', words: 'More room' })
        yield* refuse(half.id, 'just no')
        const kept = yield* kernel.invoke(questionsGet, { id: half.id })
        assert.strictEqual(kept.answer?.custom, 'just no\nAnswered before that:\n1. Change 0: good\n2. Change 1: More room')
        assert.deepStrictEqual(
          kept.review?.changes.map(change => change.mark?.verdict ?? null),
          ['good', 'change', null],
        )
      }),
    ),
  )

  it.live('tells the asking agent the size of each picture, and which are too small to judge', () =>
    withRuntime(() =>
      Effect.gen(function* () {
        const kernel = yield* Kernel
        const thread = yield* kernel.invoke(threadsCreate, { title: 'Sizes' })
        const { id: after } = yield* shot(kernel, 'tiny')
        const asked = yield* kernel.invoke(questionsAsk, {
          questions: [{ question: 'Good?', review: { changes: [{ title: 'Header', after }] } }],
          threadId: thread.id,
        })
        assert.deepStrictEqual(asked.pictures, [{ title: 'Header', width: 1, height: 1, small: true }])
        assert.include(asked.note, 'Header (1 × 1 px)')
        const option = { label: 'Tabs', preview: `<img src="data:image/png;base64,${picture}">` }
        const plain = yield* kernel.invoke(questionsAsk, {
          questions: [{ question: 'Which?', options: [option, { label: 'List' }] }],
          threadId: thread.id,
          wait: false,
        })
        assert.deepStrictEqual(plain.pictures, [{ title: 'Tabs', width: 1, height: 1, small: true }])
        const words = yield* kernel.invoke(questionsAsk, { questions: [{ question: 'Why?' }], threadId: thread.id, wait: false })
        assert.strictEqual(words.pictures, undefined)
        assert.notInclude(words.note, 'Small')
        // A phone's own width and a desktop's are fine; a narrow cut of a desktop is not.
        const sizes = [
          [390, 844],
          [1280, 800],
          [320, 700],
          [900, 500],
        ] as const
        assert.deepStrictEqual(
          sizes.map(([width, height]) => PictureSizes.small({ width, height })),
          [false, false, true, true],
        )
      }),
    ),
  )

  it.live('asks again with the reason when a picture is replaced, and keeps the earlier picture and answer', () =>
    withRuntime(() =>
      Effect.gen(function* () {
        const kernel = yield* Kernel
        const { id, changes } = yield* reviewOf(kernel, 1)
        const old = changes[0]?.after ?? ''
        yield* mark(kernel, id, 0, { verdict: 'change', words: 'Cut off' })
        const fresh = yield* shot(kernel, 'fresh')
        const replace = kernel.invoke(questionsReplacePicture, { id, change: 0, after: fresh.id, why: 'the header was cut off' })
        const other = agent('agent:other', { scope: {}, correlationId: 'other' })
        assert.include(JSON.stringify(yield* Effect.flip(replace.pipe(withInvocation(other)))), 'only the agent that asked')
        const replaced = (yield* replace).review?.changes[0]
        assert.deepNestedInclude(replaced, {
          after: fresh.id,
          mark: null,
          'replaced.why': 'the header was cut off',
          'replaced.earlier.after': old,
          'replaced.earlier.words': 'Cut off',
        })
        const late = { id, change: 0, verdict: 'good' as const, words: '', after: old, before: changes[0]?.before ?? null, seen: null }
        assert.include(JSON.stringify(yield* Effect.flip(kernel.invoke(questionsMark, late))), 'the picture was replaced')
        for (const picture of [old, fresh.id]) yield* Effect.flip(remove(kernel, picture))
      }),
    ),
  )

  it.live('is answered and sent by a person only', () =>
    withRuntime(() =>
      Effect.gen(function* () {
        const kernel = yield* Kernel
        const { id } = yield* reviewOf(kernel, 1)
        const caller = agent('agent:coder', { scope: {}, correlationId: 'mark' })
        assert.include(JSON.stringify(yield* Effect.flip(mark(kernel, id, 0, { verdict: 'good' }).pipe(withInvocation(caller)))), 'a person’s decision')
        yield* mark(kernel, id, 0, { verdict: 'good' })
        assert.include(JSON.stringify(yield* Effect.flip(send(kernel, id).pipe(withInvocation(caller)))), 'a person’s decision')
      }),
    ),
  )

  it.live('is not answered or sent by an automation a person made', () =>
    withRuntime(() =>
      Effect.gen(function* () {
        const kernel = yield* Kernel
        const { id, changes } = yield* reviewOf(kernel, 1)
        const fire = Effect.fn('fire an action')(function* (operation: string, input: Schema.Json) {
          const trigger = yield* Effect.flatMap(
            kernel.invokeEncoded('triggers.create', {
              name: operation,
              source: { type: 'timer', config: { every: '1h' } },
              action: { _tag: 'Invoke', operation, input },
            }),
            Stored,
          )

          return JSON.stringify(yield* kernel.invokeEncoded('triggers.runNow', { id: trigger.id }))
        })
        // The trigger's history keeps a refusal's hint.
        const refusal = 'Answer it in the thread'
        const shown = { after: changes[0]?.after ?? '', before: changes[0]?.before ?? null }
        assert.include(yield* fire(questionsMark.id, { id, change: 0, verdict: 'good', words: '', ...shown, seen: null }), refusal)
        assert.isNull((yield* kernel.invoke(questionsGet, { id })).review?.changes[0]?.mark)
        const { at } = yield* Effect.map(mark(kernel, id, 0, { verdict: 'good' }), marked => ({ at: marked.review?.changes[0]?.mark?.at ?? null }))
        assert.include(yield* fire(questionsSendReview.id, { id, seen: [at] }), refusal)
        assert.strictEqual((yield* kernel.invoke(questionsGet, { id })).status, 'open')
      }),
    ),
  )

  // Nobody looked at the pictures there.
  it.live('is not answered or sent by a step of a plan a person started', () =>
    withRuntime(sql =>
      Effect.gen(function* () {
        const kernel = yield* Kernel
        const { id, changes } = yield* reviewOf(kernel, 1)
        const step = Effect.fn('run a plan step')(function* (operation: string, input: Schema.Json) {
          const thread = yield* kernel.invoke(threadsCreate, { title: operation })
          yield* kernel.invoke(agentThreadRoute, { threadId: thread.id, route: { model: 'scripted/default', account: null, effort: null } })
          const started = yield* Effect.flatMap(
            kernel.invokeEncoded('plans.start', {
              threadId: thread.id,
              plan: {
                title: operation,
                steps: [{ key: 'answer', run: [{ _tag: 'Invoke', operation, input }], condition: { _tag: 'Event', name: 'never' } }],
              },
            }),
            Schema.decodeUnknownEffect(Schema.Struct({ runId: Schema.String })),
          )

          return JSON.stringify(yield* sql`SELECT result FROM run_activities WHERE run_id = ${started.runId}`)
        })
        const refused = 'a visual review is a person’s decision'
        // Each call is made again by the person: only who made it differs.
        const good = { id, change: 0, verdict: 'good' as const, words: '', after: changes[0]?.after ?? '', before: changes[0]?.before ?? null, seen: null }
        assert.include(yield* step(questionsMark.id, good), refused)
        assert.isNull((yield* kernel.invoke(questionsGet, { id })).review?.changes[0]?.mark)
        const marked = yield* kernel.invoke(questionsMark, good)
        const answers = { id, seen: [marked.review?.changes[0]?.mark?.at ?? null] }
        assert.include(yield* step(questionsSendReview.id, answers), refused)
        assert.strictEqual((yield* kernel.invoke(questionsGet, { id })).status, 'open')
        assert.strictEqual((yield* kernel.invoke(questionsSendReview, answers)).status, 'answered')
      }),
    ),
  )

  it.live('has its pictures replaced only from the thread that asked', () =>
    withRuntime(() =>
      Effect.gen(function* () {
        const review = yield* agentReview(yield* Kernel)
        assert.include(JSON.stringify(yield* Effect.flip(review.elsewhere)), 'only the agent that asked')
        assert.strictEqual(yield* review.shown, review.after)
        yield* review.own
        assert.strictEqual(yield* review.shown, review.fresh)
      }),
    ),
  )

  it.live('keeps the pictures it was answered for once it was sent', () =>
    withRuntime(() =>
      Effect.gen(function* () {
        const kernel = yield* Kernel
        const review = yield* agentReview(kernel)
        yield* mark(kernel, review.id, 0, { verdict: 'good' })
        yield* send(kernel, review.id)
        assert.include(JSON.stringify(yield* Effect.flip(review.own)), 'this visual review is already')
        assert.strictEqual(yield* review.shown, review.after)
      }),
    ),
  )

  it.live('keeps its pictures once it was withdrawn', () =>
    withRuntime(() =>
      Effect.gen(function* () {
        const kernel = yield* Kernel
        const review = yield* agentReview(kernel)
        yield* kernel.invoke(questionsWithdraw, { id: review.id })
        assert.include(JSON.stringify(yield* Effect.flip(review.own)), 'this visual review is already')
        assert.strictEqual(yield* review.shown, review.after)
      }),
    ),
  )
})
