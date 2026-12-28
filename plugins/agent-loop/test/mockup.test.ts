import * as NodeServices from '@effect/platform-node/NodeServices'
import { assert, describe, it } from '@effect/vitest'
import { Kernel, type KernelShape } from '@notrecode/kernel/kernel-service'
import { threadsCreate } from '@notrecode/threads/contracts'
import { Effect, Result, Schema } from 'effect'
import { MockupAsk, type MockupAnswer } from '../src/mockup-contracts.ts'
import {
  questionsAnswer,
  questionsAsk,
  questionsBoard,
  questionsGet,
  questionsLink,
  questionsMarkMockup,
  questionsSendMockup,
} from '../src/question-contracts.ts'
import { scratch, session } from './harness.ts'

const page = '<style>[data-pick-layout="list"] .grid{display:none}</style><div class="grid">Grid</div>'
const layout = {
  id: 'layout',
  title: 'Layout',
  options: [
    { id: 'grid', label: 'Grid' },
    { id: 'list', label: 'List' },
  ],
  recommended: { option: 'list', reason: 'Titles stay whole.' },
}
const actions = {
  id: 'actions',
  title: 'Row actions',
  options: [
    { id: 'hover', label: 'On hover' },
    { id: 'always', label: 'Always' },
  ],
}
const none: MockupAnswer = { option: null, change: false, note: '', comments: [], attachments: [] }
const comment = {
  id: 'c1',
  words: 'too tight',
  spot: { path: '0.1', label: 'Save', u: 0.5, v: 0.5, x: 0.25, y: 0.4 },
  picks: { layout: 'list', actions: 'hover' },
  width: 1080,
}

const ask = (kernel: KernelShape, threadId: string, mockup: MockupAsk) =>
  Effect.map(kernel.invoke(questionsAsk, { questions: [{ question: 'Which files page?', mockup }], threadId }), asked => asked.questionId)

const mark = (kernel: KernelShape, id: string, decision: string, answer: MockupAnswer) =>
  Effect.flatMap(kernel.invoke(questionsGet, { id }), question =>
    kernel.invoke(questionsMarkMockup, { id, decision, answer, seen: question.mockup?.decisions.find(each => each.id === decision)?.mark?.at ?? null }),
  )

const send = (kernel: KernelShape, id: string, words?: string) =>
  Effect.flatMap(kernel.invoke(questionsGet, { id }), question =>
    kernel.invoke(questionsSendMockup, {
      id,
      seen: question.mockup?.decisions.map(each => each.mark?.at ?? null) ?? [],
      ...(words === undefined ? {} : { comment: words }),
    }),
  )

const withThread = <A, E>(use: (kernel: KernelShape, threadId: string) => Effect.Effect<A, E, Kernel>) =>
  Effect.gen(function* () {
    const dirs = yield* scratch

    return yield* session(
      { home: dirs.home, workspace: dirs.workspace, turns: [], config: true },
      Effect.gen(function* () {
        const kernel = yield* Kernel
        const thread = yield* kernel.invoke(threadsCreate, { title: 'Files page' })

        return yield* use(kernel, thread.id)
      }),
    )
  }).pipe(Effect.scoped, Effect.provide(NodeServices.layer))

describe('a mockup set', () => {
  it.live('is sent with a pick, a change with its comment, and what is still open', () =>
    withThread((kernel, threadId) =>
      Effect.gen(function* () {
        const density = { ...actions, id: 'density', title: 'Density' }
        const id = yield* ask(kernel, threadId, { page, decisions: [layout, actions, density] })
        assert.include(JSON.stringify(yield* Effect.flip(kernel.invoke(questionsAnswer, { id, selected: ['Grid'] }))), 'decision by decision')
        assert.include(JSON.stringify(yield* Effect.flip(send(kernel, id))), 'nothing is answered')

        yield* mark(kernel, id, 'layout', { ...none, option: 'list' })
        yield* mark(kernel, id, 'actions', { option: 'hover', change: true, note: 'Bigger target', comments: [comment], attachments: [] })
        const row = (yield* kernel.invoke(questionsBoard, {})).rows.find(each => each.id === `q:${id}`)
        assert.deepStrictEqual(row?.mockup, { decisions: 3, progress: '1 chosen, 1 to change, 1 open' })

        const sent = yield* send(kernel, id, 'Nice direction')
        assert.deepStrictEqual(sent.answer?.selected, ['Feedback'])
        assert.strictEqual(
          sent.answer?.custom,
          [
            '1. Layout (layout): chosen B · List',
            '2. Row actions (actions): change it, closest is A · On hover',
            '   Note: Bigger target',
            '   - on A · On hover at “Save” (25% across, 40% down, 1080 px wide): too tight',
            '3. Density (density): open, not chosen',
            'Comment on the whole set: Nice direction',
            'Do not build what depends on an open decision; ask it again when you need it.',
          ].join('\n'),
        )
      }),
    ),
  )

  it.live('hands the agent the files of each decision and of the whole set, named by their place, and refuses one that was not uploaded', () =>
    withThread((kernel, threadId) =>
      Effect.gen(function* () {
        const file = (digit: string) => ({
          _tag: 'AttachmentRef' as const,
          uri: `artifact:sha256:${digit.repeat(64)}`,
          mediaType: 'image/png',
          name: 'image.png',
        })
        const id = yield* ask(kernel, threadId, { page, decisions: [layout, actions] })
        const outside = mark(kernel, id, 'layout', { ...none, attachments: [{ ...file('1'), uri: 'file:///etc/hosts' }] })
        assert.include(JSON.stringify(yield* Effect.flip(outside)), 'no uploaded artifact')
        yield* mark(kernel, id, 'layout', { ...none, option: 'list', attachments: [file('1')] })
        yield* mark(kernel, id, 'actions', { ...none, change: true, attachments: [file('2'), file('1')] })
        const seen = (yield* kernel.invoke(questionsGet, { id })).mockup?.decisions.map(each => each.mark?.at ?? null) ?? []
        const many = Array.from({ length: 100 }, (_, index) => ({ ...file('3'), uri: `artifact:sha256:${String(index).padStart(64, 'a')}` }))
        assert.include(JSON.stringify(yield* Effect.flip(kernel.invoke(questionsSendMockup, { id, seen, attachments: many }))), 'has 102 files')
        const sent = yield* kernel.invoke(questionsSendMockup, { id, seen, attachments: [file('3')] })

        assert.deepStrictEqual(sent.answer?.attachments, [file('1'), file('2'), file('3')])
        assert.deepStrictEqual(sent.mockup?.attachments, [file('3')])
        assert.strictEqual(
          sent.answer?.custom,
          [
            '1. Layout (layout): chosen B · List',
            '   Files: image.png (file 1)',
            '2. Row actions (actions): none fits, change it',
            '   Files: image.png (file 2), image.png (file 1)',
            'Files for the whole set: image.png (file 3)',
          ].join('\n'),
        )
      }),
    ),
  )

  it.live('keeps the answer another window saved, and a link added meanwhile keeps both', () =>
    withThread((kernel, threadId) =>
      Effect.gen(function* () {
        const id = yield* ask(kernel, threadId, { page, decisions: [layout, actions] })
        const saved = kernel.invoke(questionsMarkMockup, { id, decision: 'layout', answer: { ...none, option: 'list' }, seen: null })
        yield* saved
        yield* saved
        const other = kernel.invoke(questionsMarkMockup, { id, decision: 'layout', answer: { ...none, option: 'grid' }, seen: null })
        assert.include(JSON.stringify(yield* Effect.flip(other)), 'another window')
        const stale = kernel.invoke(questionsSendMockup, { id, seen: [null, null] })
        assert.include(JSON.stringify(yield* Effect.flip(stale)), 'nothing was sent')
        yield* kernel.invoke(questionsLink, { id, kind: 'pr', value: '12' })
        assert.strictEqual((yield* kernel.invoke(questionsGet, { id })).mockup?.decisions[0]?.mark?.option, 'list')
      }),
    ),
  )

  it.live('that follows another keeps the picks it did not change and asks the others again', () =>
    withThread((kernel, threadId) =>
      Effect.gen(function* () {
        const first = yield* ask(kernel, threadId, { page, decisions: [layout, actions] })
        yield* mark(kernel, first, 'layout', { ...none, option: 'list' })
        yield* mark(kernel, first, 'actions', { ...none, change: true, note: 'Neither' })
        const redrawn = { ...actions, options: [...actions.options, { id: 'menu', label: 'In a menu' }] }
        const next = yield* ask(kernel, threadId, { page: `${page}<p>v2`, decisions: [layout, redrawn], follows: first })

        assert.deepInclude(yield* kernel.invoke(questionsGet, { id: first }), { status: 'withdrawn', withdrawnReason: 'asked again' })
        const decisions = (yield* kernel.invoke(questionsGet, { id: next })).mockup?.decisions ?? []
        assert.deepStrictEqual(
          decisions.map(each => [each.mark?.option ?? null, each.earlier]),
          [
            ['list', null],
            [null, 'none fits, change it\n   Note: Neither'],
          ],
        )

        const again = yield* ask(kernel, threadId, { page, decisions: [{ ...layout, again: true }, redrawn], follows: next })
        const reopened = (yield* kernel.invoke(questionsGet, { id: again })).mockup?.decisions[0]
        assert.deepStrictEqual([reopened?.mark, reopened?.earlier], [null, 'chosen B · List'])

        const elsewhere = yield* kernel.invoke(threadsCreate, { title: 'Another thread' })
        assert.include(
          JSON.stringify(yield* Effect.flip(ask(kernel, elsewhere.id, { page, decisions: [layout], follows: again }))),
          'nothing can be carried over',
        )
      }),
    ),
  )
})

describe('a mockup ask', () => {
  const decode = Schema.decodeUnknownResult(MockupAsk)
  const own = (decision: typeof actions) => ({ ...decision, options: decision.options.map(option => ({ ...option, page })) })

  it('needs one page that draws the picks combined once it has several decisions', () => {
    assert.isTrue(Result.isSuccess(decode({ page, decisions: [layout, actions] })))
    assert.isTrue(Result.isSuccess(decode({ decisions: [own(actions)] })))
    for (const [refused, why] of [
      [{ decisions: [own(layout), own(actions)] }, 'shared `page`'],
      [{ decisions: [layout] }, 'every option its own'],
      [{ page, decisions: [layout, layout] }, 'share the id layout'],
      [{ page, decisions: [{ ...layout, recommended: { option: 'cards', reason: 'x' } }] }, 'none of its options'],
    ] as const)
      assert.include(String(Result.isFailure(decode(refused)) ? decode(refused) : ''), why)
  })
})
