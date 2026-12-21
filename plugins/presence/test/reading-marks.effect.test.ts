import { Subscription } from '@effect/ui'
import { Popover, PopoverEvents } from '@effect/ui-kit'
import { HtmlScene } from '@effect/ui/html/testing'
import { Locator } from '@effect/ui/testing'
import { IslandEvents } from '@notrecode/web-plugin'
import { assert, describe, it } from 'vitest'
import type { PresenceView, Watcher } from '../src/contracts/heartbeat.ts'
import { readingMarks, toolReadingMarks } from '../src/ui-metadata.ts'
import { Configure, ReadingMarksMessage, ReadingMarksNoDeps, ResolveColors } from '../src/ui/reading-marks.ts'

/**
 * Reading marks in the timeline (M19, D54): each other person's reading place (their `thread` focus on a message) is a
 * 16 px avatar at the right of that message's row, and an agent's is on the tool call it runs now (from
 * `presence.whereabouts`). Marks are places, not cursors: no caret, no selection. Every row reads the one
 * `presence.changed` stream the header chip follows; the server already masks the focus of a person who hides where
 * they are (`presence.test.ts`), so a row draws only what it is given, never the reader nor the one the reader follows.
 * A still mark dims after a minute and goes after five; a mark that moves onto a row fades in unless the page scrolls.
 */

const watcher = (over: Partial<Watcher> & Pick<Watcher, 'participant'>): Watcher => ({
  kind: 'human',
  via: 'web',
  session: `web-${over.participant}`,
  name: null,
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

const on = (anchor: string) => ({ panel: 'thread', anchor })
const me = watcher({ participant: 'me', name: 'Me', focus: on('m1') })
const bea = watcher({ participant: 'bea', name: 'Bea', focus: on('m1') })
const coder = watcher({
  participant: 'run:r1',
  kind: 'agent',
  via: 'agent',
  source: 'run',
  runId: 'r1',
  agent: { id: 'coder', name: 'notrecode', glyph: '', tone: 2 },
  activity: 'running',
})

const view = (watchers: ReadonlyArray<Watcher>): PresenceView => ({
  thread: 't1',
  state: 'attended',
  watching: new Set(watchers.map(each => each.participant)).size,
  watchers,
  heartbeatMillis: 15_000,
  ttlMillis: 45_000,
})

/** A view of the thread as the page got it, at `at` on its clock, while scrolling or not. */
const changed = (watchers: ReadonlyArray<Watcher>, at = 0, scrolling = false) => ReadingMarksMessage.Changed({ view: view(watchers), at, scrolling })

const changes = Subscription.keyOf('presence-marks', 't1')
const clock = Subscription.keyOf('presence-marks-clock')
const marks = Locator.attr('data-presence', 'marks')
const mark = (participant: string) => Locator.attr('data-mark', participant)
const extra = Locator.attr('data-part', 'presence-extra')
const arrived = Locator.attr('data-arrived', '')

/** A message row's marks, configured for `messageId` and read by `me`, who follows `following` (`''`: nobody). */
const messageRow = (messageId: string, following = '') => {
  const s = HtmlScene.start(ReadingMarksNoDeps, {})
  s.resolve(Configure, ReadingMarksMessage.Configured({ threadId: 't1', place: 'message', anchor: messageId, self: 'me', status: '', following }))
  return s
}

/** A tool row for `callId`, its call in `status`. */
const toolRow = (callId: string, status = 'running') => {
  const s = HtmlScene.start(ReadingMarksNoDeps, {})
  s.resolve(Configure, ReadingMarksMessage.Configured({ threadId: 't1', place: 'tool', anchor: callId, self: 'me', status, following: '' }))
  return s
}

const agentWhere = Subscription.keyOf('presence-mark-agent', 'run:r1')
const runs = (call: string, thread = 't1') =>
  ReadingMarksMessage.AgentMoved({ where: { participant: 'run:r1', thread, focus: { panel: 'tool', anchor: call } } })

describe('the presence reading marks', () => {
  it('are timeline.message.meta and timeline.tool.meta items the page loads from the presence package', () => {
    assert.deepStrictEqual(readingMarks, {
      _tag: 'SlotItem',
      plugin: 'presence',
      slot: 'timeline.message.meta',
      id: 'presence.reading-marks',
      title: 'Who is reading here',
      source: { _tag: 'Island', module: '@notrecode/presence/ui/reading-marks' },
    })
    assert.deepStrictEqual(toolReadingMarks, {
      _tag: 'SlotItem',
      plugin: 'presence',
      slot: 'timeline.tool.meta',
      id: 'presence.tool-reading-marks',
      title: 'Which agent works here',
      source: { _tag: 'Island', module: '@notrecode/presence/ui/reading-marks' },
    })
  })

  it("draws another person's mark on the message they read, named on hover, and a press follows them", () => {
    const s = messageRow('m1')
    // Nobody is known yet: the row draws nothing, not an empty margin.
    s.expect(marks).toBeAbsent()
    s.subscription(changes, changed([me, bea]))
    s.expect(mark('bea')).toHaveAttribute('data-tip', 'Bea is reading here')
    s.expect(mark('bea')).toHaveAttribute('data-shape', 'circle')
    s.expect(mark('bea')).toHaveText('B')
    // The row keeps its meta in view while someone reads it, as an open comment count does.
    s.expect(marks).toHaveAttribute('data-meta-pinned', '')
    // A reading place, not a cursor: no caret and no selection are drawn.
    s.expect(Locator.attr('data-part', 'caret')).toBeAbsent()
    s.expect(Locator.attr('data-part', 'selection')).toBeAbsent()
    // Each person's colour is asked once, then painted.
    s.expectHas(ResolveColors.make({ ids: ['bea'] }))
    s.resolve(ResolveColors, ReadingMarksMessage.Colored({ colors: { bea: 'green' } }))
    s.expect(mark('bea')).toHaveAttribute('data-color', 'green')
    // A press follows her, in her colour; the mark is a follow control, so the press itself does not end the follow.
    s.expect(mark('bea')).toHaveAttribute('data-follow-control', '')
    s.click(mark('bea'))
    s.emitted(IslandEvents.RunCommand({ command: 'presence.follow', input: { participant: 'bea', name: 'Bea', color: 'green' } }))
  })

  it('moves with the reader: the mark leaves the message they scrolled away from and lands on the next', () => {
    const first = messageRow('m1')
    const second = messageRow('m2')
    first.subscription(changes, changed([me, bea]))
    second.subscription(changes, changed([me, bea]))
    first.resolve(ResolveColors, ReadingMarksMessage.Colored({ colors: {} }))
    first.expect(mark('bea')).toExist()
    second.expect(mark('bea')).toBeAbsent()
    const moved = changed([me, { ...bea, focus: on('m2') }], 1_000)
    first.subscription(changes, moved)
    second.subscription(changes, moved)
    first.expect(marks).toBeAbsent()
    second.expectHas(ResolveColors.make({ ids: ['bea'] }))
    second.expect(mark('bea')).toHaveAttribute('data-tip', 'Bea is reading here')
  })

  it('draws no mark for the reader, nor for a person who hides where they are, and dims a stale one', () => {
    const s = messageRow('m1')
    // The server sends a hidden person's focus as null: listed in the header, placed nowhere.
    const hidden = watcher({ participant: 'cy', name: 'Cy', focus: null })
    s.subscription(changes, changed([me, hidden]))
    s.expect(marks).toBeAbsent()
    s.expect(mark('me')).toBeAbsent()
    s.expect(mark('cy')).toBeAbsent()
    // A watcher that stopped heartbeating keeps its place, dimmed, and says it was there.
    s.subscription(changes, changed([me, { ...bea, stale: true }]))
    s.expect(mark('bea')).toHaveAttribute('data-stale', 'true')
    s.expect(mark('bea')).toHaveAttribute('data-tip', 'Bea was reading here')
  })

  it('stacks several readers of one message, three faces and +N past three', () => {
    const s = messageRow('m1')
    const reader = (participant: string, name: string) => watcher({ participant, name, focus: on('m1') })
    const others = [bea, reader('cy', 'Cy'), reader('dee', 'Dee'), reader('eve', 'Eve'), reader('fay', 'Fay')]
    // One person in two tabs on the same message is one mark.
    s.subscription(changes, changed([me, ...others, { ...bea, session: 'web-bea-2' }]))
    s.expect(mark('bea')).toExist()
    s.expect(mark('cy')).toExist()
    s.expect(mark('dee')).toExist()
    s.expect(mark('eve')).toBeAbsent()
    s.expect(extra).toHaveText('+2')
    // The tip names only who "+N" stands for, the faces already name the rest.
    s.expect(extra).toHaveAttribute('data-tip', 'Also reading here: Eve and Fay')
    s.expect(extra).toHaveAttribute('aria-label', 'Everyone reading here: Bea, Cy, Dee, Eve and Fay')
    s.expect(marks).toHaveAttribute('aria-label', 'Reading here: Bea, Cy, Dee and 2 more')
  })

  it("draws an agent's square on the tool call it runs, from where it works, and a press follows the run", () => {
    const s = toolRow('call-2')
    s.subscription(changes, changed([me, bea, coder]))
    // A person reading a message is not on a tool row, and the agent is nowhere until it names a call.
    s.expect(marks).toBeAbsent()
    const where = Subscription.keyOf('presence-mark-agent', 'run:r1')
    assert.include(s.subscriptions, where, 'each agent on the thread is followed to the call it runs')
    s.subscription(where, ReadingMarksMessage.AgentMoved({ where: { participant: 'run:r1', thread: 't1', focus: { panel: 'tool', anchor: 'call-1' } } }))
    s.expect(marks).toBeAbsent()
    s.subscription(where, ReadingMarksMessage.AgentMoved({ where: { participant: 'run:r1', thread: 't1', focus: { panel: 'tool', anchor: 'call-2' } } }))
    s.expect(mark('run:r1')).toHaveAttribute('data-shape', 'square')
    s.expect(mark('run:r1')).toHaveAttribute('data-tip', 'notrecode is working here')
    s.click(mark('run:r1'))
    s.emitted(IslandEvents.RunCommand({ command: 'presence.follow', input: { participant: 'run:r1', name: 'notrecode' } }))
    // A call in another thread is not this row's, and the run that ended takes its mark with it.
    s.subscription(where, ReadingMarksMessage.AgentMoved({ where: { participant: 'run:r1', thread: 't2', focus: { panel: 'tool', anchor: 'call-2' } } }))
    s.expect(marks).toBeAbsent()
    s.subscription(where, ReadingMarksMessage.AgentMoved({ where: { participant: 'run:r1', thread: 't1', focus: { panel: 'tool', anchor: 'call-2' } } }))
    s.subscription(changes, changed([me, bea]))
    s.expect(marks).toBeAbsent()
    assert.notInclude(s.subscriptions, where, 'an agent that left is not followed any more')
  })

  // M38 (D102): the mark stays its run's, the press follows the agent itself from this thread.
  it('a press on an agent with an identity follows the agent from this thread, and following it hides its mark', () => {
    const identity = 'agent:coder@did:key:z6Mkinstall'
    const named = { ...coder, agent: { id: 'coder', name: 'notrecode', glyph: '', tone: 2, identity } }
    const s = toolRow('call-2')
    s.subscription(changes, changed([me, named]))
    s.subscription(agentWhere, runs('call-2'))
    s.expect(mark('run:r1')).toHaveAttribute('data-shape', 'square')
    s.click(mark('run:r1'))
    s.emitted(IslandEvents.RunCommand({ command: 'presence.follow', input: { participant: identity, name: 'notrecode', thread: 't1' } }))
    s.subscription('following', ReadingMarksMessage.FollowingChanged({ participant: identity }))
    s.expect(marks).toBeAbsent()
  })

  it('a message row follows no agent, and a hidden tab follows nothing', () => {
    const s = messageRow('m1')
    s.subscription(changes, changed([me, coder]))
    assert.notInclude(s.subscriptions, Subscription.keyOf('presence-mark-agent', 'run:r1'))
    assert.include(s.subscriptions, changes)
    s.subscription('visibility', ReadingMarksMessage.Hidden())
    assert.notInclude(s.subscriptions, changes)
    s.subscription('visibility', ReadingMarksMessage.Shown())
    assert.include(s.subscriptions, changes)
  })

  it('never draws the one the page follows: the follow frame already says where they are', () => {
    const s = messageRow('m1', 'bea')
    s.subscription(changes, changed([me, bea]))
    s.expect(marks).toBeAbsent()
    // The page stops following her: her mark comes back; following her again takes it away.
    s.subscription('following', ReadingMarksMessage.FollowingChanged({ participant: '' }))
    s.expect(mark('bea')).toExist()
    s.subscription('following', ReadingMarksMessage.FollowingChanged({ participant: 'bea' }))
    s.expect(marks).toBeAbsent()
  })

  it('dims a person still on one message for a minute and drops them after five, by the clock it runs only while someone is here', () => {
    const s = messageRow('m1')
    s.subscription(changes, changed([me], 0))
    assert.notInclude(s.subscriptions, clock, 'a row nobody reads runs no timer')
    s.subscription(changes, changed([me, bea], 1_000))
    s.resolve(ResolveColors, ReadingMarksMessage.Colored({ colors: {} }))
    assert.include(s.subscriptions, clock)
    s.expect(mark('bea')).toHaveAttribute('data-stale', 'false')
    s.subscription(clock, ReadingMarksMessage.Ticked({ now: 60_999 }))
    s.expect(mark('bea')).toHaveAttribute('data-stale', 'false')
    s.subscription(clock, ReadingMarksMessage.Ticked({ now: 61_000 }))
    s.expect(mark('bea')).toHaveAttribute('data-stale', 'true')
    s.expect(mark('bea')).toHaveAttribute('data-tip', 'Bea was reading here')
    // A heartbeat that finds her on the same message does not wake her mark: only a move does.
    s.subscription(changes, changed([me, bea], 120_000))
    s.expect(mark('bea')).toHaveAttribute('data-stale', 'true')
    s.subscription(clock, ReadingMarksMessage.Ticked({ now: 301_000 }))
    s.expect(marks).toBeAbsent()
    assert.notInclude(s.subscriptions, clock, 'the clock stops with the last mark')
    // She moves away and back: a fresh place, a fresh mark.
    s.subscription(changes, changed([me, { ...bea, focus: on('m2') }], 302_000))
    s.subscription(changes, changed([me, bea], 303_000))
    s.expect(mark('bea')).toHaveAttribute('data-stale', 'false')
  })

  it('never dims nor drops a person who chose not to show idle (M75): still on one message, she is still reading', () => {
    const s = messageRow('m1')
    const steady = { ...bea, hidesIdle: true }
    s.subscription(changes, changed([me, steady], 1_000))
    s.resolve(ResolveColors, ReadingMarksMessage.Colored({ colors: {} }))
    s.expect(mark('bea')).toHaveAttribute('data-stale', 'false')
    assert.notInclude(s.subscriptions, clock, 'no clock: nothing about her mark changes with time')
    s.subscription(changes, changed([me, steady], 400_000))
    s.expect(mark('bea')).toHaveAttribute('data-stale', 'false')
    s.expect(mark('bea')).toHaveAttribute('data-tip', 'Bea is reading here')
  })

  it('fades in a mark that moves onto the row, never the ones drawn with it, nor while the page scrolls', () => {
    const s = messageRow('m1')
    const cy = watcher({ participant: 'cy', name: 'Cy', focus: on('m2') })
    // The first view is where everyone already was: drawn still.
    s.subscription(changes, changed([me, bea, cy], 0))
    s.resolve(ResolveColors, ReadingMarksMessage.Colored({ colors: {} }))
    s.expect(mark('bea')).toExist()
    s.expect(arrived).toHaveCount(0)
    // Cy moves here while the page is still: her mark fades in, Bea's stays still.
    s.subscription(changes, changed([me, bea, { ...cy, focus: on('m1') }], 1_000))
    s.resolve(ResolveColors, ReadingMarksMessage.Colored({ colors: {} }))
    s.expect(arrived).toHaveCount(1)
    s.expect(mark('cy')).toHaveAttribute('data-arrived', '')
    // Cy leaves, then comes back while the page scrolls: the rows already move, the mark lands still.
    s.subscription(changes, changed([me, bea, cy], 2_000))
    s.subscription(changes, changed([me, bea, { ...cy, focus: on('m1') }], 3_000, true))
    s.expect(mark('cy')).toExist()
    s.expect(arrived).toHaveCount(0)
  })

  it('marks an agent only on the call it runs now, its latest, and never counts it toward +N', () => {
    const s = toolRow('call-2')
    s.subscription(changes, changed([me, coder]))
    s.subscription(agentWhere, runs('call-2'))
    s.expect(mark('run:r1')).toExist()
    // Its next call is the latest: the mark leaves this row, even though this call's row was not redrawn yet.
    s.subscription(agentWhere, runs('call-3'))
    s.expect(marks).toBeAbsent()
    s.subscription(agentWhere, runs('call-2'))
    // An agent between calls (it waits on an approval, not running) is marked nowhere.
    s.subscription(changes, changed([me, { ...coder, activity: 'waiting-approval' }]))
    s.expect(marks).toBeAbsent()
    // Four people with their own tool focus here and the agent: three faces, +1, and the agent beside them uncounted.
    const onCall = (participant: string, name: string) => watcher({ participant, name, focus: { panel: 'tool', anchor: 'call-2' } })
    s.subscription(changes, changed([me, coder, onCall('bea', 'Bea'), onCall('cy', 'Cy'), onCall('dee', 'Dee'), onCall('eve', 'Eve')]))
    s.expect(mark('run:r1')).toExist()
    s.expect(mark('dee')).toExist()
    s.expect(mark('eve')).toBeAbsent()
    s.expect(extra).toHaveText('+1')
    s.expect(extra).toHaveAttribute('data-tip', 'Also here: Eve')
  })

  it('marks no agent on a call that is not running', () => {
    const s = toolRow('call-2', 'done')
    s.subscription(changes, changed([me, coder]))
    s.subscription(agentWhere, runs('call-2'))
    s.expect(marks).toBeAbsent()
  })

  it('opens the list of everyone here from +N, or the stripe on a phone, and a row in it follows', () => {
    const s = messageRow('m1')
    const reader = (participant: string, name: string) => watcher({ participant, name, focus: on('m1') })
    s.subscription(changes, changed([me, bea, reader('cy', 'Cy')]))
    // Two readers: no +N on a wide screen, but the same control is the phone's stripe, one colour per reader.
    s.expect(extra).toHaveAttribute('data-count', '0')
    s.expect(extra).toHaveAttribute('data-edge', '')
    s.expect(Locator.attr('data-part', 'presence-edge')).toHaveCount(2)
    s.resolve(ResolveColors, ReadingMarksMessage.Colored({ colors: {} }))
    s.childEmit(Popover, 'presence-marks-list', PopoverEvents.RequestedOpen({ triggerId: 'presence-marks-message-m1', reason: 'trigger-press' }))
    s.expect(extra).toHaveAttribute('aria-expanded', 'true')
    s.expect(Locator.attr('data-follow', 'cy')).toHaveText('CCyreading')
    s.click(Locator.attr('data-follow', 'cy'))
    s.emitted(IslandEvents.RunCommand({ command: 'presence.follow', input: { participant: 'cy', name: 'Cy' } }))
    s.expect(extra).toHaveAttribute('aria-expanded', 'false')
  })
})
