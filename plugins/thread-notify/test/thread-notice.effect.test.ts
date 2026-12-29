import { Menu, MenuEvents } from '@effect/ui-kit'
import { HtmlScene } from '@effect/ui/html/testing'
import { Locator } from '@effect/ui/testing'
import { assert, describe, it } from '@effect/vitest'
import { threadNoticeItem } from '../src/ui-metadata.ts'
import { IslandEvents } from '@notrecode/web-plugin'
import { truncate } from '@notrecode/web-plugin/design'
import { Effect } from 'effect'
import type { ThreadNotice } from '../src/notice-data.ts'
import threadNoticeIsland, {
  entriesFromParams,
  entriesFromParts,
  ReadNotices,
  ThreadNotice as ThreadNoticeComponent,
  ThreadNoticeMessage,
  ThreadNoticeNoDeps,
} from '../src/ui/thread-notice.ts'

/**
 * A notice from another thread (`timeline.part:thread-notify.notice`) reads as one quiet row: the target's state, its
 * title as a link, what happened, the age and the quote of the latest notice; a run of notices from one thread folds into
 * one row with a count, and the menu stops the subscription. The row reads only the typed payload, never the agent text.
 */

const at = new Date(2026, 11, 3, 22, 4).getTime()
const forbidden = '[thread notice] raw agent text; threads.unsubscribe { "threadId": "th-child" }'

const turn = (over: Partial<Extract<ThreadNotice, { _tag: 'Turn' }>> = {}): ThreadNotice => ({
  _tag: 'Turn',
  target: 'th-child',
  subscriber: 'th-lead',
  title: 'Fix the parser',
  runId: 'run-1',
  status: 'completed',
  reason: null,
  answer: { text: 'parser fixed', cut: false },
  ...over,
})

const question = (over: Partial<Extract<ThreadNotice, { _tag: 'Question' }>> = {}): ThreadNotice => ({
  _tag: 'Question',
  target: 'th-question',
  subscriber: 'th-lead',
  title: 'Curious child',
  questions: [{ question: 'Which parser should I fix?', choices: ['json', 'yaml'] }],
  ...over,
})

const goal = (over: Partial<Extract<ThreadNotice, { _tag: 'Goal' }>> = {}): ThreadNotice => ({
  _tag: 'Goal',
  target: 'th-goal',
  subscriber: 'th-lead',
  title: 'Goal child',
  goalId: 'goal-1',
  phase: 'blocked',
  objective: 'Publish the release',
  detail: { text: 'the registry token is missing on this host', cut: false },
  ...over,
})

const single = (payload: ThreadNotice | string, input: { readonly messageId?: string; readonly at?: number; readonly text?: string } = {}) => ({
  messageId: input.messageId ?? 'm1',
  at: String(input.at ?? at),
  data: typeof payload === 'string' ? payload : JSON.stringify(payload),
  text: input.text ?? forbidden,
})

const grouped = (entries: ReadonlyArray<{ readonly messageId: string; readonly at: number; readonly payload: ThreadNotice | string }>) =>
  JSON.stringify(
    entries.map(entry => ({
      messageId: entry.messageId,
      at: entry.at,
      data: typeof entry.payload === 'string' ? entry.payload : JSON.stringify(entry.payload),
      text: forbidden,
    })),
  )

const drawn = (params: Readonly<Record<string, string>>, now = at, parts?: string) =>
  Effect.gen(function* () {
    const s = yield* HtmlScene.make(ThreadNoticeNoDeps, parts === undefined ? {} : { parts })
    s.expectHas(ReadNotices.make()).resolve(ReadNotices, ThreadNoticeMessage.Loaded({ entries: entriesFromParams(params), now }))

    return s
  })

const row = (thread: string) => Locator.attr('data-thread', thread)
const part = (name: string) => Locator.attr('data-part', name)
const inRow = (thread: string, name: string) => Locator.inside(row(thread), part(name))
const menuKey = 'thread-notice-menu:th-child:m1'
const hasClass = (atoms: string) => new RegExp(`(?:^|\\s)${atoms}(?:\\s|$)`, 'u')
const lacksClass = (atoms: string) => new RegExp(`^(?!.*(?:^|\\s)${atoms}(?:\\s|$))`, 'u')

describe('the thread notice row', () => {
  it.effect('is the slot item for a thread-notify.notice part, drawn by the provided island component', () =>
    Effect.sync(() => {
      assert.deepStrictEqual(threadNoticeItem, {
        _tag: 'SlotItem',
        plugin: 'thread-notify',
        slot: 'timeline.part:thread-notify.notice',
        id: 'thread-notify.notice',
        title: 'Thread notices',
        group: true,
        source: { _tag: 'Island', module: '@notrecode/thread-notify/ui/thread-notice' },
      })
      assert.strictEqual(threadNoticeIsland.component, ThreadNoticeComponent)
      assert.strictEqual(threadNoticeIsland.events, IslandEvents)
    }),
  )

  it.effect('reads a grouped parts prop and a single data param, and keeps unreadable data as text', () =>
    Effect.sync(() => {
      const first = turn({ runId: 'run-1' })
      const second = question()
      const entries = entriesFromParts(
        grouped([
          { messageId: 'm1', at, payload: first },
          { messageId: 'm2', at: at + 1000, payload: second },
        ]),
        [],
      )
      assert.deepStrictEqual(
        entries.map(entry => [entry.messageId, entry.at, entry.notice]),
        [
          ['m1', at, first],
          ['m2', at + 1000, second],
        ],
      )
      const lone = entriesFromParams(single(first, { messageId: 'm9', at: at + 5 }))
      assert.deepStrictEqual(lone, [{ messageId: 'm9', at: at + 5, notice: first, text: forbidden }])
      const broken = entriesFromParams(single('{', { text: 'unreadable fallback words' }))
      assert.deepStrictEqual(broken, [{ messageId: 'm1', at, notice: null, text: 'unreadable fallback words' }])
      assert.deepStrictEqual(entriesFromParts('{broken', lone), lone)
    }),
  )

  it.effect('a finished turn names the thread, its state and age, opens the thread, and shows just now for now', () =>
    Effect.gen(function* () {
      const s = yield* drawn(single(turn()), at + 4 * 60_000)
      s.expect(row('th-child')).toHaveAttribute('data-state', 'completed')
      s.expect(inRow('th-child', 'thread-notice-title')).toHaveText('Fix the parser')
      s.expect(inRow('th-child', 'thread-notice-title')).toHaveAttribute('role', 'link')
      s.expect(inRow('th-child', 'thread-notice-words')).toHaveText('finished')
      s.expect(inRow('th-child', 'thread-notice-age')).toHaveText('4m ago')
      s.expect(inRow('th-child', 'thread-notice-age')).toHaveAttribute('data-tip', new Date(at).toLocaleString())
      s.expect(inRow('th-child', 'thread-notice-quote')).toHaveText('parser fixed')
      s.expect(Locator.text('[thread notice]', { exact: false })).toBeAbsent()
      s.expect(Locator.text('threads.unsubscribe', { exact: false })).toBeAbsent()
      s.click(inRow('th-child', 'thread-notice-title')).emitted(
        IslandEvents.RunCommand({ command: 'thread.open', input: { threadId: 'th-child', title: 'Fix the parser' } }),
      )
      s.fire(inRow('th-child', 'thread-notice-title'), 'click', { ctrl: true }).emitted(
        IslandEvents.RunCommand({
          command: 'thread.open',
          input: { threadId: 'th-child', title: 'Fix the parser', newTab: true, background: true },
        }),
      )
      const fresh = yield* drawn(single(turn()), at)
      fresh.expect(inRow('th-child', 'thread-notice-age')).toHaveText('just now')
    }),
  )

  it.effect('a failed turn shows its reason and says it ended without an answer', () =>
    Effect.gen(function* () {
      const s = yield* drawn(single(turn({ status: 'failed', reason: 'out of tokens', answer: null })))
      s.expect(row('th-child')).toHaveAttribute('data-state', 'failed')
      s.expect(inRow('th-child', 'thread-notice-words')).toHaveText('failed')
      s.expect(inRow('th-child', 'thread-notice-quote')).toHaveText(/out of tokens[\s\S]*Ended without an answer\./u)
    }),
  )

  it.effect('a long failure reason offers the toggle, and opened draws it whole without truncate', () =>
    Effect.gen(function* () {
      const reason = 'the registry token expired before the parser could finish the pass '.repeat(4).slice(0, 200)
      const s = yield* drawn(single(turn({ status: 'failed', reason, answer: null })))
      const reasonLine = Locator.attr('data-thread-notice-reason', '')
      const toggle = inRow('th-child', 'thread-notice-toggle')
      s.expect(reasonLine).toHaveText(reason)
      s.expect(reasonLine).toHaveAttribute('class', hasClass(truncate))
      s.expect(toggle).toHaveText('Show more')
      s.expect(toggle).toHaveAttribute('aria-expanded', 'false')
      s.click(toggle)
      s.expect(toggle).toHaveText('Show less')
      s.expect(toggle).toHaveAttribute('aria-expanded', 'true')
      s.expect(reasonLine).toHaveText(reason)
      s.expect(reasonLine).toHaveAttribute('class', lacksClass(truncate))
    }),
  )

  it.effect('a question shows the question and its choices as a quiet comma list', () =>
    Effect.gen(function* () {
      const s = yield* drawn(single(question()))
      s.expect(row('th-question')).toHaveAttribute('data-state', 'question')
      s.expect(inRow('th-question', 'thread-notice-words')).toHaveText('asked a question')
      s.expect(inRow('th-question', 'thread-notice-quote')).toHaveText(/Which parser should I fix\?[\s\S]*json, yaml/u)
    }),
  )

  it.effect('a blocked goal shows its objective and its reason', () =>
    Effect.gen(function* () {
      const s = yield* drawn(single(goal()))
      s.expect(row('th-goal')).toHaveAttribute('data-state', 'blocked')
      s.expect(inRow('th-goal', 'thread-notice-words')).toHaveText('is blocked on its goal')
      s.expect(inRow('th-goal', 'thread-notice-quote')).toHaveText(/Publish the release[\s\S]*the registry token is missing on this host/u)
    }),
  )

  it.effect('a multi-line answer opens as Markdown and closes back to plain text', () =>
    Effect.gen(function* () {
      const s = yield* drawn(single(turn({ answer: { text: 'First line\n\n**bold** second line', cut: false } })))
      const toggle = inRow('th-child', 'thread-notice-toggle')
      const quote = inRow('th-child', 'thread-notice-quote')
      const body = Locator.inside(row('th-child'), Locator.attr('data-thread-notice-body', ''))
      s.expect(body).toHaveText('First line bold second line')
      s.expect(Locator.inside(quote, Locator.tag('strong'))).toBeAbsent()
      s.expect(toggle).toHaveText('Show more')
      s.expect(toggle).toHaveAttribute('aria-expanded', 'false')
      s.click(toggle)
      s.expect(toggle).toHaveText('Show less')
      s.expect(toggle).toHaveAttribute('aria-expanded', 'true')
      s.expect(Locator.inside(quote, Locator.tag('strong'))).toHaveText('bold')
      s.expect(Locator.text('**', { exact: false })).toBeAbsent()
      s.click(toggle)
      s.expect(body).toHaveText('First line bold second line')
      s.expect(Locator.inside(quote, Locator.tag('strong'))).toBeAbsent()
    }),
  )

  it.effect('a closed quote drops code fence lines and keeps the code lines', () =>
    Effect.gen(function* () {
      const answer = { text: '# Parser fixed\n\n```ts\nexport const parserReady = true\n```\n\nIt works now.', cut: false }
      const s = yield* drawn(single(turn({ answer })))
      const body = Locator.inside(row('th-child'), Locator.attr('data-thread-notice-body', ''))
      s.expect(body).toHaveText('Parser fixed export const parserReady = true It works now.')
      s.expect(Locator.text('```', { exact: false })).toBeAbsent()
    }),
  )

  it.effect('a cut body that ends on a fence puts the ellipsis on a new line when opened', () =>
    Effect.gen(function* () {
      const answer = { text: '# Parser fixed\n\n```\nexport const parserReady = true\n```', cut: true }
      const s = yield* drawn(single(turn({ answer })))
      const body = Locator.inside(row('th-child'), Locator.attr('data-thread-notice-body', ''))
      const toggle = inRow('th-child', 'thread-notice-toggle')
      s.expect(toggle).toHaveText('Show more')
      s.expect(body).toHaveText('Parser fixed export const parserReady = true…')
      s.click(toggle)
      s.expect(Locator.inside(body, Locator.tag('pre'))).toHaveText('export const parserReady = true')
      s.expect(body).toHaveText(/Parser fixed[\s\S]*export const parserReady = true[\s\S]*…\s*$/u)
      s.expect(Locator.text('```', { exact: false })).toBeAbsent()
    }),
  )

  it.effect('a cut body offers Show more, never shows more than its data holds, and ends opened with Open thread', () =>
    Effect.gen(function* () {
      const answer = { text: 'a'.repeat(320), cut: true }
      const s = yield* drawn(single(turn({ answer })))
      const body = Locator.inside(row('th-child'), Locator.attr('data-thread-notice-body', ''))
      const toggle = inRow('th-child', 'thread-notice-toggle')
      s.expect(toggle).toHaveText('Show more')
      s.expect(toggle).toHaveAttribute('aria-expanded', 'false')
      s.expect(body).toHaveText(`${answer.text}…`)
      s.click(toggle)
      s.expect(toggle).toHaveText('Show less')
      s.expect(body).toHaveText(`${answer.text}…`)
      s.expect(Locator.attr('data-thread-notice-open', '')).toHaveText('Open thread')
      s.click(Locator.attr('data-thread-notice-open', '')).emitted(
        IslandEvents.RunCommand({ command: 'thread.open', input: { threadId: 'th-child', title: 'Fix the parser' } }),
      )
    }),
  )

  it.effect('three notices from one thread fold into one row with a count, listing the earlier ones newest first', () =>
    Effect.gen(function* () {
      const s = yield* drawn(
        {},
        at,
        grouped([
          { messageId: 'm1', at: at - 180_000, payload: turn({ answer: { text: 'first answer', cut: false } }) },
          { messageId: 'm2', at: at - 120_000, payload: turn({ answer: { text: 'second answer', cut: false } }) },
          { messageId: 'm3', at, payload: turn({ answer: { text: 'third answer', cut: false } }) },
        ]),
      )
      s.expect(row('th-child')).toHaveCount(1)
      s.expect(Locator.attr('data-part', 'thread-notice')).toHaveCount(1)
      const count = inRow('th-child', 'thread-notice-count')
      s.expect(count).toHaveText('3 notices')
      s.expect(count).toHaveAttribute('aria-expanded', 'false')
      s.expect(Locator.text('second answer')).toBeAbsent()
      s.click(count)
      s.expect(count).toHaveAttribute('aria-expanded', 'true')
      s.expect(row('th-child')).toHaveText(/third answer[\s\S]*second answer[\s\S]*first answer/u)
      s.click(count)
      s.expect(count).toHaveAttribute('aria-expanded', 'false')
      s.expect(Locator.text('second answer')).toBeAbsent()
    }),
  )

  it.effect('A, A, B, A gives three rows in order', () =>
    Effect.gen(function* () {
      const alpha = { target: 'th-a', title: 'Alpha' }
      const beta = { target: 'th-b', title: 'Beta' }
      const s = yield* drawn(
        {},
        at,
        grouped([
          { messageId: 'm1', at, payload: turn({ ...alpha, answer: { text: 'a1', cut: false } }) },
          { messageId: 'm2', at: at + 1000, payload: turn({ ...alpha, answer: { text: 'a2', cut: false } }) },
          { messageId: 'm3', at: at + 2000, payload: turn({ ...beta, answer: { text: 'b1', cut: false } }) },
          { messageId: 'm4', at: at + 3000, payload: turn({ ...alpha, answer: { text: 'a4', cut: false } }) },
        ]),
      )
      s.expect(part('thread-notice')).toHaveCount(3)
      assert.deepStrictEqual(
        s.all(part('thread-notice')).map(element => String(element.attrs?.['data-thread'] ?? element.props?.['data-thread'])),
        ['th-a', 'th-b', 'th-a'],
      )
    }),
  )

  it.effect('Stop these notices emits the page unsubscribe command for the target and subscriber', () =>
    Effect.gen(function* () {
      const s = yield* drawn(single(turn()))
      s.childEmit(Menu, menuKey, MenuEvents.RequestedOpen({ reason: 'trigger-press', triggerId: menuKey }))
      s.childEmit(Menu, menuKey, MenuEvents.Picked({ value: 'stop' })).emitted(
        IslandEvents.RunCommand({
          command: 'threadnotify.unsubscribe',
          input: { threadId: 'th-child', subscriberThreadId: 'th-lead' },
        }),
      )
    }),
  )

  it.effect('undecodable data falls back to the message text in a plain pre-wrap block, with no error', () =>
    Effect.gen(function* () {
      const s = yield* drawn(single('{broken', { text: 'plain words from the notice' }))
      s.expect(Locator.tag('pre')).toHaveText('plain words from the notice')
      s.expect(part('thread-notice')).toBeAbsent()
      s.expect(Locator.attr('role', 'alert')).toBeAbsent()
    }),
  )

  it.effect('two folds on one page open and close separately', () =>
    Effect.gen(function* () {
      const alpha = { target: 'th-a', title: 'Alpha' }
      const beta = { target: 'th-b', title: 'Beta' }
      const s = yield* drawn(
        {},
        at,
        grouped([
          { messageId: 'a1', at, payload: turn({ ...alpha, answer: { text: 'older alpha answer', cut: false } }) },
          { messageId: 'a2', at: at + 1000, payload: turn({ ...alpha, answer: { text: 'newer alpha answer', cut: false } }) },
          { messageId: 'b1', at: at + 2000, payload: turn({ ...beta, answer: { text: 'older beta answer', cut: false } }) },
          { messageId: 'b2', at: at + 3000, payload: turn({ ...beta, answer: { text: 'newer beta answer', cut: false } }) },
        ]),
      )
      const alphaCount = inRow('th-a', 'thread-notice-count')
      const betaCount = inRow('th-b', 'thread-notice-count')
      s.expect(alphaCount).toHaveAttribute('aria-expanded', 'false')
      s.expect(betaCount).toHaveAttribute('aria-expanded', 'false')
      s.expect(Locator.text('older alpha answer')).toBeAbsent()
      s.expect(Locator.text('older beta answer')).toBeAbsent()
      s.click(alphaCount)
      s.expect(alphaCount).toHaveAttribute('aria-expanded', 'true')
      s.expect(betaCount).toHaveAttribute('aria-expanded', 'false')
      s.expect(Locator.text('older alpha answer')).toExist()
      s.expect(Locator.text('older beta answer')).toBeAbsent()
      s.click(betaCount)
      s.expect(alphaCount).toHaveAttribute('aria-expanded', 'true')
      s.expect(betaCount).toHaveAttribute('aria-expanded', 'true')
      s.click(alphaCount)
      s.expect(alphaCount).toHaveAttribute('aria-expanded', 'false')
      s.expect(betaCount).toHaveAttribute('aria-expanded', 'true')
      s.expect(Locator.text('older alpha answer')).toBeAbsent()
      s.expect(Locator.text('older beta answer')).toExist()
    }),
  )

  it.effect('an opened quote stays open when the parts prop grows and shows the newest answer', () =>
    Effect.gen(function* () {
      const initial = [{ messageId: 'm1', at: at - 2000, payload: turn({ answer: { text: 'first line\n\nfirst body', cut: false } }) }]
      const grown = [...initial, { messageId: 'm2', at, payload: turn({ answer: { text: 'newest line\n\nnewest body', cut: false } }) }]
      const s = yield* drawn({}, at, grouped(initial))
      const toggle = inRow('th-child', 'thread-notice-toggle')
      const body = Locator.inside(row('th-child'), Locator.attr('data-thread-notice-body', ''))
      s.expect(toggle).toHaveText('Show more')
      s.click(toggle)
      s.expect(toggle).toHaveAttribute('aria-expanded', 'true')
      s.expect(toggle).toHaveText('Show less')
      s.expect(body).toHaveText(/first line[\s\S]*first body/u)
      s.props({ parts: grouped(grown) })
      s.expect(toggle).toHaveAttribute('aria-expanded', 'true')
      s.expect(toggle).toHaveText('Show less')
      s.expect(body).toHaveText(/newest line[\s\S]*newest body/u)
      s.expect(Locator.text('first line', { exact: false })).toBeAbsent()
    }),
  )

  it.effect('an opened fold stays open when the parts prop grows and shows the newest answer', () =>
    Effect.gen(function* () {
      const initial = [
        { messageId: 'm1', at: at - 2000, payload: turn({ answer: { text: 'earliest answer', cut: false } }) },
        { messageId: 'm2', at: at - 1000, payload: turn({ answer: { text: 'middle answer', cut: false } }) },
      ]
      const grown = [...initial, { messageId: 'm3', at, payload: turn({ answer: { text: 'newest line\n\nnewest body', cut: false } }) }]
      const s = yield* drawn({}, at, grouped(initial))
      const count = inRow('th-child', 'thread-notice-count')
      s.expect(count).toHaveText('2 notices')
      s.click(count)
      s.expect(count).toHaveAttribute('aria-expanded', 'true')
      s.expect(Locator.text('earliest answer')).toExist()
      s.props({ parts: grouped(grown) })
      s.expect(count).toHaveText('3 notices')
      s.expect(count).toHaveAttribute('aria-expanded', 'true')
      s.expect(Locator.text('earliest answer')).toExist()
      s.expect(Locator.text('middle answer')).toExist()
      s.expect(Locator.text('newest line', { exact: false })).toExist()
    }),
  )
})
