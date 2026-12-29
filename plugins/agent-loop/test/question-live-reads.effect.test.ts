// @vitest-environment happy-dom
import { Component } from '@effect/ui'
import { BrowserHost } from '@effect/ui/html'
import { assert, describe, it } from '@effect/vitest'
import { PageTime } from '@notrecode/kernel-test/page-time'
import { projectsList } from '@notrecode/threads/projects'
import { Disconnected } from '@notrecode/transport/client'
import { IslandParams } from '@notrecode/web-plugin'
import { KernelClient } from '@notrecode/web-plugin/client'
import { Effect, Layer, Queue, Schema, type Scope, Stream, SubscriptionRef } from 'effect'
import { questionBoardOf } from '../src/question-board.ts'
import { type Question, type QuestionRow, questionsAnswerMany, questionsBoard, questionsPending, questionsWatch } from '../src/question-contracts.ts'
import { QuestionCard } from '../src/ui/question-card.ts'
import questionStatus from '../src/ui/question-status.ts'
import { Questions } from '../src/ui/questions.ts'

/**
 * The questions list and the question form mounted in a page, while questions keep changing. Each change used to restart
 * the read in flight, so a list that takes longer to read than the pause between two changes never moved on screen.
 */

const takes = '300 millis'

const question = (over: Partial<Question>): Question => ({
  id: 'q-1',
  askedBy: 'agent:coder',
  recipient: 'person:alice',
  threadId: 't1',
  question: 'Which store?',
  options: [{ label: 'Postgres' }, { label: 'SQLite' }],
  multiSelect: false,
  allowCustom: true,
  preview: null,
  status: 'open',
  answer: null,
  links: [],
  createdAt: 1,
  expiresAt: 9_000_000,
  ...over,
})

/** A form of two: the second question's words carry how many changes there were when the form was read. */
const form = (changes: number, detached: boolean) => [
  question({ id: 'q-1', ...(detached ? { detached } : {}) }),
  question({ id: 'q-2', question: `changes ${changes}.`, ...(detached ? { detached } : {}) }),
]

const row = (changes: number): QuestionRow => ({
  id: 'q:q-1',
  text: `changes ${changes}.`,
  status: 'open',
  detail: '',
  source: 'question',
  direction: 'asked-me',
  directionText: 'Asked you',
  participant: 'agent:coder',
  threadId: 't1',
  anchor: null,
  mark: 'idle',
  options: [],
  multiSelect: false,
  allowCustom: true,
  answer: null,
  proposal: null,
  links: [],
  link: null,
  askedAt: 1,
  answeredAt: null,
  othersAnsweredAt: null,
  updatedAt: 1,
  expiresAt: null,
  needsPerson: true,
  followUp: false,
  missingWorkLink: false,
  path: null,
  line: null,
  cardDetail: '',
  cardText: '',
  cardValue: '',
  cardWho: '',
  cardWhoName: '',
  cardMark: '',
  cardNewAt: null,
  age: '',
  latestAnswer: false,
})

const server = Effect.gen(function* () {
  const events = yield* Queue.unbounded<object>()
  const status = yield* SubscriptionRef.make<'connected' | 'reconnecting'>('connected')
  const seen = { changes: 0, asked: 0, answered: 0, failing: false, detached: false }
  const read = <A>(answer: () => A) =>
    Effect.gen(function* () {
      seen.asked += 1
      const found = answer()
      yield* Effect.delay(
        Effect.sync(() => {
          seen.answered += 1
        }),
        takes,
      )

      return found
    })
  const answerTo = (id: string): Effect.Effect<unknown> => {
    if (id === questionsBoard.id) return read(() => questionBoardOf([row(seen.changes)], { now: 0, viewer: 'person:alice' }))
    if (id === questionsPending.id) return read(() => form(seen.changes, seen.detached))
    // An answer that takes 3 s and is refused.
    if (id === questionsAnswerMany.id)
      return Effect.delay(
        Effect.succeed({
          results: ['q-1', 'q-2'].map(each => ({ id: each, question: null, refused: { message: 'The store is full', hint: 'Send it again.' } })),
        }),
        '3 seconds',
      )
    if (id === projectsList.id) return Effect.succeed({ projects: [] })
    return Effect.succeed(id === 'threads.titles' ? { threads: [] } : { seen: [] })
  }
  const client = KernelClient.of({
    participant: { id: 'person:alice', kind: 'human' },
    invoke: operation =>
      Effect.suspend(() =>
        seen.failing && operation.id === questionsPending.id
          ? Effect.andThen(
              Effect.sync(() => {
                seen.asked += 1
              }),
              Effect.fail(new Disconnected({ message: 'the server stopped' })),
            )
          : Effect.flatMap(answerTo(operation.id), answer => Schema.decodeUnknownEffect(operation.output)(answer).pipe(Effect.orDie)),
      ),
    invokeById: () => Effect.succeed({}),
    stream: operation =>
      operation.id === questionsWatch.id
        ? Stream.fromQueue(events).pipe(Stream.mapEffect(event => Schema.decodeUnknownEffect(operation.output)(event).pipe(Effect.orDie)))
        : Stream.empty,
    generations: Stream.empty,
    status: SubscriptionRef.changes(status),
    nextAttempt: Stream.empty,
    retryNow: Effect.void,
    protocol: Effect.succeed(2),
    backlog: Effect.succeed({ streams: 0, queued: 0 }),
  })
  const element = yield* Effect.acquireRelease(
    Effect.sync(() => document.body.appendChild(document.createElement('div'))),
    created => Effect.sync(() => created.remove()),
  )

  return {
    seen,
    status,
    client,
    element,
    change: Effect.suspend(() => {
      seen.changes += 1
      return Queue.offer(events, { questionId: 'q-1', threads: ['t1'], recipient: 'person:alice' })
    }),
  }
})

type Page = Effect.Success<typeof server>

const inThread = Layer.succeed(IslandParams, IslandParams.of({ threadId: 't1' }))

/** Mounts a view on a fresh server and lets its first reads end. */
const opened = <E>(mount: (page: Page) => Effect.Effect<unknown, E, KernelClient | Scope.Scope>, detached = false) =>
  Effect.gen(function* () {
    globalThis.localStorage.clear()
    const page = yield* server
    page.seen.detached = detached
    yield* mount(page).pipe(Effect.provideService(KernelClient, page.client), PageTime.mounted)
    yield* PageTime.pass(1_000)

    return page
  })

const list = opened(page =>
  BrowserHost.mountEffect(Questions.pipe(Component.provide(Layer.succeed(IslandParams, IslandParams.of({})))), {}, page.element, { head: false }),
)
const composerForm = opened(page => BrowserHost.mountEffect(QuestionCard.pipe(Component.provide(inThread)), {}, page.element, { head: false }))
const statusForm = opened(page => BrowserHost.mountEffect(questionStatus.component.pipe(Component.provide(inThread)), {}, page.element, { head: false }), true)

/** How many changes the view on screen knows of, or -1 while it draws none. The full stop parts it from the question's place ("2 of 2") behind it. */
const drawn = (page: Page) => Number(/changes (\d+)\./u.exec(page.element.textContent ?? '')?.[1] ?? -1)

/** 50 changes, 200 ms apart. */
const busy = (page: Page) => Effect.repeat(Effect.andThen(page.change, PageTime.pass(200)), { times: 49 })

const press = (page: Page, selector: string) => {
  const found = page.element.querySelector<HTMLElement>(selector)
  assert.isNotNull(found, selector)
  found?.click()
}

for (const [name, view] of [
  ['the questions list', list],
  ['the form on the composer', composerForm],
  ['the form in Status', statusForm],
] as const)
  describe(`${name} in a page`, () => {
    it.effect('shows newer questions while changes never stop, and the last one after them', () =>
      Effect.gen(function* () {
        const page = yield* view
        yield* busy(page)
        const during = `${drawn(page)} after ${page.seen.changes} changes in 10 s; ${page.seen.asked} reads asked, ${page.seen.answered} answered`
        assert.isAtLeast(drawn(page), 45, during)
        assert.isAtMost(page.seen.asked, 24, during)
        assert.isAtLeast(page.seen.answered, page.seen.asked - 1, during)
        yield* PageTime.pass(2300)
        assert.strictEqual(drawn(page), 50, during)
        const rested = page.seen.asked
        yield* PageTime.pass(5_000)
        assert.strictEqual(page.seen.asked, rested, 'reading rests once nothing changes')
      }).pipe(Effect.scoped),
    )

    it.effect('reads once the connection is back, for what changed during the cut', () =>
      Effect.gen(function* () {
        const page = yield* view
        const before = page.seen.asked
        page.seen.changes = 7
        yield* SubscriptionRef.set(page.status, 'reconnecting')
        yield* PageTime.pass(1_000)
        yield* SubscriptionRef.set(page.status, 'connected')
        yield* PageTime.pass(1_000)
        assert.deepStrictEqual([page.seen.asked - before, drawn(page)], [1, 7])
      }).pipe(Effect.scoped),
    )
  })

/** Answers half of the form: a choice on the first question, words and the focus in the second one's field. */
const halfAnswer = (page: Page) => {
  press(page, '[data-question-answer="q-1"] [data-question-choice="SQLite"]')
  const field = page.element.querySelector<HTMLElement>('[data-question-own-answer="q-2"]')
  field?.setAttribute('tabindex', '0')
  field?.focus()
  field?.dispatchEvent(new CustomEvent('draft-input', { detail: { value: 'neither' } }))
  return field
}

const choiceOf = (page: Page) =>
  page.element.querySelector('[data-question-answer="q-1"] [data-question-choice="SQLite"]')?.getAttribute('aria-checked') ?? 'no choice'

const fieldOf = (page: Page) => page.element.querySelector<HTMLElement & { readonly value?: string }>('[data-question-own-answer="q-2"]')

describe('a half-answered form', () => {
  it.effect('keeps the choice, the words and the focus through every new read', () =>
    Effect.gen(function* () {
      const page = yield* composerForm
      const field = halfAnswer(page)
      yield* busy(page)
      yield* PageTime.pass(2300)
      assert.strictEqual(drawn(page), 50)
      assert.strictEqual(choiceOf(page), 'true')
      assert.strictEqual(fieldOf(page)?.value, 'neither')
      assert.strictEqual(fieldOf(page), field, 'the field is the same element')
      assert.strictEqual(document.activeElement, field)
    }).pipe(Effect.scoped),
  )

  it.effect('reads nothing while its answers are on their way, then once, and keeps saying why they were refused', () =>
    Effect.gen(function* () {
      const page = yield* composerForm
      halfAnswer(page)
      yield* PageTime.pass(100)
      press(page, '[data-question-submit]')
      yield* PageTime.pass(100)
      const before = page.seen.asked
      yield* Effect.repeat(Effect.andThen(page.change, PageTime.pass(200)), { times: 9 })
      assert.strictEqual(page.seen.asked, before, 'no read while the answers are on their way')
      yield* PageTime.pass(3_000)
      assert.strictEqual(drawn(page), 10, 'what changed meanwhile')
      yield* busy(page)
      assert.include(page.element.querySelector('[role="alert"]')?.textContent ?? '', 'The store is full')
      assert.deepStrictEqual([choiceOf(page), fieldOf(page)?.value], ['true', 'neither'])
    }).pipe(Effect.scoped),
  )

  it.effect('stays on screen when it cannot be read, and catches up after', () =>
    Effect.gen(function* () {
      const page = yield* composerForm
      halfAnswer(page)
      page.seen.failing = true
      yield* page.change
      yield* PageTime.pass(1_000)
      assert.deepStrictEqual([drawn(page), choiceOf(page), fieldOf(page)?.value], [0, 'true', 'neither'])
      page.seen.failing = false
      yield* page.change
      // The failed read is tried again after 2 s; a change does not hurry it.
      yield* PageTime.pass(3_000)
      assert.strictEqual(drawn(page), 2)
    }).pipe(Effect.scoped),
  )
})
