// @vitest-environment happy-dom
import { Subscription } from '@effect/ui'
import { HtmlScene } from '@effect/ui/html/testing'
import { Popover, PopoverEvents } from '@effect/ui-kit'
import { Locator } from '@effect/ui/testing'
import { assert, describe, it } from '@effect/vitest'
import { KernelClient } from '@notrecode/web-plugin/client'
import { Effect, Stream } from 'effect'
import { TestClock } from 'effect/testing'
import type { PresenceView, Watcher, WatchAnswer } from '../src/contracts/heartbeat.ts'
import type { PresenceOverview, RowWatcher } from '../src/contracts/views.ts'
import { Configure, HereNowMessage, HereNowNoDeps, ResolveColors } from '../src/ui/here-now.ts'
import { type LeftPerson, RecentlyLeft } from '../src/ui/recently-left.ts'
import { ReadVisibility, ResolveColors as WatchingColors, Watch, WatchingMessage, WatchingNoDeps } from '../src/ui/watching.ts'

/**
 * Recently left (M22): a person who was here and disconnected stays listed for 10 minutes, dimmed, "left 4m ago", in the
 * header's people list and in Here now; never on a thread row, never in a count, never an agent. The page's own memory of
 * the overview it already follows: never stored, never sent.
 */

const minute = 60_000

const face = (participant: string, name: string, kind: RowWatcher['kind'] = 'human'): RowWatcher => ({
  participant,
  kind,
  name,
  agent: kind === 'agent' ? { id: participant, name, glyph: '', tone: 1 } : null,
  focus: null,
  runId: null,
  activity: null,
})
const ada = face('ada', 'Ada Lovelace')
const bea = face('bea', 'Bea Rivers')
const coder = face('agent:coder', 'notrecode', 'agent')

const overviewOf = (...threads: ReadonlyArray<readonly [string, ReadonlyArray<RowWatcher>]>): PresenceOverview => ({
  threads: threads.map(([thread, watchers]) => ({ thread, title: `Thread ${thread}`, watching: watchers.length, watchers: [...watchers] })),
})

const lease = (participant: string, over: Partial<Watcher> = {}): Watcher => ({
  participant,
  kind: 'human',
  via: 'web',
  session: `web-${participant}`,
  name: participant,
  agent: null,
  runId: null,
  focus: null,
  source: 'lease',
  since: 0,
  seenAt: 0,
  ageMillis: 0,
  stale: false,
  activity: null,
  following: null,
  origin: null,
  presenting: false,
  ...over,
})

const listing = (thread: string, watchers: ReadonlyArray<Watcher>): PresenceView => ({
  thread,
  state: 'attended',
  watching: watchers.length,
  watchers: [...watchers],
  heartbeatMillis: 15_000,
  ttlMillis: 45_000,
})

const left = (participant: string, name: string, thread: string, at: number): LeftPerson => ({ participant, name, thread, title: `Thread ${thread}`, at })

describe('recently left: what the page remembers', () => {
  it('one the overview stops naming is asked about; one it never named (an agent, the first overview) is not', () => {
    const first = RecentlyLeft.observe(RecentlyLeft.empty, overviewOf(['t1', [ada, bea, coder]]), 0)
    assert.deepStrictEqual(first.gone, [], 'the first overview names everyone for the first time')
    assert.deepStrictEqual([...first.memory.seen.keys()], ['ada', 'bea'], 'persons only: an agent is never remembered')
    const second = RecentlyLeft.observe(first.memory, overviewOf(['t1', [ada]]), 1000)
    assert.deepStrictEqual(
      second.gone.map(person => person.participant),
      ['bea'],
    )
    assert.deepStrictEqual(RecentlyLeft.observe(second.memory, overviewOf(['t1', [ada]]), 2000).gone, [], 'asked once: a second island hears nothing new')
    // Moving to another thread is not leaving.
    assert.deepStrictEqual(RecentlyLeft.observe(first.memory, overviewOf(['t2', [bea]], ['t1', [ada]]), 1000).gone, [])
  })

  it('gone and not listed on their thread: left now; listed and quiet: left when they went quiet; listed and fresh: still here', () => {
    const gone = RecentlyLeft.observe(RecentlyLeft.observe(RecentlyLeft.empty, overviewOf(['t1', [ada, bea]]), 0).memory, overviewOf(['t1', [ada]]), 0)
    const [person] = gone.gone
    if (person === undefined) throw new Error('bea is gone')
    assert.deepStrictEqual(RecentlyLeft.judge(gone.memory, person, listing('t1', [lease('ada')]), 5 * minute).left, [
      left('bea', 'Bea Rivers', 't1', 5 * minute),
    ])
    assert.deepStrictEqual(RecentlyLeft.judge(gone.memory, person, listing('t1', [lease('bea', { stale: true, ageMillis: minute })]), 5 * minute).left, [
      left('bea', 'Bea Rivers', 't1', 4 * minute),
    ])
    assert.deepStrictEqual(RecentlyLeft.judge(gone.memory, person, listing('t1', [lease('bea')]), 5 * minute).left, [], 'hidden where, or past the faces')
    assert.deepStrictEqual(RecentlyLeft.judge(gone.memory, person, null, 5 * minute).left, [left('bea', 'Bea Rivers', 't1', 5 * minute)], 'a refused list')
  })

  it('one who comes back is no longer left, and a late answer does not put them back', () => {
    const start = RecentlyLeft.observe(RecentlyLeft.empty, overviewOf(['t1', [ada, bea]]), 0).memory
    const gone = RecentlyLeft.observe(start, overviewOf(['t1', [ada]]), 0)
    const [person] = gone.gone
    if (person === undefined) throw new Error('bea is gone')
    const judged = RecentlyLeft.judge(gone.memory, person, null, 0)
    assert.lengthOf(RecentlyLeft.observe(judged, overviewOf(['t1', [ada, bea]]), minute).memory.left, 0)
    const back = RecentlyLeft.observe(gone.memory, overviewOf(['t1', [ada, bea]]), 0).memory
    assert.lengthOf(RecentlyLeft.judge(back, person, null, minute).left, 0)
  })

  it('is listed for 10 minutes, the latest first, and says how long ago in minutes', () => {
    const people = [left('bea', 'Bea', 't1', 0), left('cy', 'Cy', 't1', 3 * minute)]
    assert.deepStrictEqual(
      RecentlyLeft.shownAt(people, 4 * minute).map(person => person.participant),
      ['cy', 'bea'],
    )
    assert.deepStrictEqual(
      RecentlyLeft.shownAt(people, RecentlyLeft.leftMillis).map(person => person.participant),
      ['cy'],
      'gone after 10 min',
    )
    assert.strictEqual(RecentlyLeft.ago(30_000), 'left just now')
    assert.strictEqual(RecentlyLeft.ago(4 * minute + 59_000), 'left 4m ago')
    assert.isAtLeast(RecentlyLeft.tickMillis, 30_000)
    assert.isAtMost(RecentlyLeft.tickMillis, 60_000)
  })

  it.effect('the page hears the overview and asks presence.list once per person gone; it sends nothing else', () =>
    Effect.gen(function* () {
      RecentlyLeft.reset()
      const asked: Array<{ readonly id: string; readonly input: { readonly thread?: string } }> = []
      const client = KernelClient.of({
        participant: { id: 'me', kind: 'human' },
        invoke: ((operation: { readonly id: string }, input: { readonly thread?: string }) => {
          asked.push({ id: operation.id, input })
          return Effect.succeed(listing('t1', [lease('ada')]))
        }) as never,
        invokeById: (() => Effect.die('unused')) as never,
        stream: (() => Stream.empty) as never,
        generations: Stream.empty,
        status: Stream.empty,
        nextAttempt: Stream.empty,
        retryNow: Effect.void,
        protocol: Effect.succeed(2),
        backlog: Effect.succeed({ streams: 0, queued: 0 }),
      })
      yield* TestClock.adjust(minute)
      yield* RecentlyLeft.heard(overviewOf(['t1', [ada, bea, coder]])).pipe(Effect.provideService(KernelClient, client))
      yield* RecentlyLeft.heard(overviewOf(['t1', [ada]])).pipe(Effect.provideService(KernelClient, client))
      yield* RecentlyLeft.heard(overviewOf(['t1', [ada]])).pipe(Effect.provideService(KernelClient, client))
      assert.deepStrictEqual(asked, [{ id: 'presence.list', input: { thread: 't1' } }], 'the agent leaving asks nothing')
      assert.deepStrictEqual(RecentlyLeft.now().left, [left('bea', 'Bea Rivers', 't1', minute)])
      RecentlyLeft.reset()
    }),
  )
})

describe('recently left: Here now', () => {
  const leftRow = (participant: string) => Locator.attr('data-left', participant)
  const time = (participant: string) => Locator.inside(leftRow(participant), Locator.attr('data-part', 'here-left-time'))

  const sidebar = (overview: PresenceOverview, people: ReadonlyArray<LeftPerson>, now: number) =>
    Effect.gen(function* () {
      const s = yield* HtmlScene.make(HereNowNoDeps, {})
      s.resolve(Configure, HereNowMessage.Placed({ header: false }))
      s.subscription('presence-here', HereNowMessage.Received({ overview }))
      // Colours are asked for the faces named; nobody named, nothing asked.
      if (overview.threads.length > 0) s.resolve(ResolveColors, HereNowMessage.Colored({ colors: {} }))
      s.subscription('presence-left', HereNowMessage.LeftChanged({ left: people, now }))

      return s
    })

  it.effect('lists who left dimmed with the time, after the people here, and never counts them', () =>
    Effect.gen(function* () {
      const s = yield* sidebar(overviewOf(['t1', [ada]]), [left('bea', 'Bea Rivers', 't1', 0)], 4 * minute)
      s.expect(time('bea')).toHaveText('left 4m ago')
      s.expect(Locator.inside(leftRow('bea'), Locator.attr('data-part', 'here-name'))).toHaveText('Bea Rivers')
      s.expect(Locator.attr('data-part', 'here-count')).toHaveText('1')
      // No press: they are gone, so the row neither jumps nor follows.
      s.expect(Locator.inside(leftRow('bea'), Locator.attr('data-follow-control'))).toBeAbsent()
      assert.include(s.subscriptions, Subscription.keyOf('presence-left-tick'))
      s.subscription(Subscription.keyOf('presence-left-tick'), HereNowMessage.LeftTicked({ now: 9 * minute }))
      s.expect(time('bea')).toHaveText('left 9m ago')
      s.subscription(Subscription.keyOf('presence-left-tick'), HereNowMessage.LeftTicked({ now: 10 * minute }))
      s.expect(leftRow('bea')).toBeAbsent()
      assert.notInclude(s.subscriptions, Subscription.keyOf('presence-left-tick'), 'no clock while no such row is drawn')
    }),
  )

  it.effect('keeps the section while only those who left are listed, with no count', () =>
    Effect.gen(function* () {
      const s = yield* sidebar(overviewOf(), [left('bea', 'Bea Rivers', 't1', 0)], minute)
      s.expect(Locator.attr('data-here-now', 'shown')).toHaveCount(1)
      s.expect(time('bea')).toHaveText('left 1m ago')
      s.expect(Locator.attr('data-part', 'here-count')).toBeAbsent()
    }),
  )
})

describe('recently left: the header people list', () => {
  const answer = (watchers: ReadonlyArray<Watcher>): WatchAnswer => ({
    ...listing('t1', watchers),
    joined: false,
    self: { participant: 'ada', session: 'web-ada', presenting: false },
  })

  it('lists who left this thread dimmed with the time, under the people here, never in the stack count', () => {
    const s = HtmlScene.start(WatchingNoDeps, {})
    s.resolve(Watch, WatchingMessage.Seen({ answer: answer([lease('ada'), lease('cy', { name: 'Cy' })]), sent: false }))
    s.resolve(WatchingColors, WatchingMessage.Colored({ colors: {} }))
    s.subscription('presence-left', WatchingMessage.LeftChanged({ left: [left('bea', 'Bea Rivers', 't1', 0), left('dee', 'Dee', 't9', 0)], now: 4 * minute }))
    s.childEmit(Popover, 'presence-list', PopoverEvents.RequestedOpen({ triggerId: 'presence-chip', reason: 'trigger-press' }))
    s.resolve(ReadVisibility, WatchingMessage.VisibilityRead({ shareWhere: true }))
    s.expect(Locator.inside(Locator.attr('data-left', 'bea'), Locator.attr('data-part', 'presence-left-time'))).toHaveText('left 4m ago')
    s.expect(Locator.attr('data-left', 'dee')).toBeAbsent()
    s.expect(Locator.attr('id', 'presence-chip')).toHaveAttribute('aria-label', '2 watching: Cy')
  })
})
