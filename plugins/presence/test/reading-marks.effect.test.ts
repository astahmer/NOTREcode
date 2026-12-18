import { Subscription } from '@effect/ui'
import { HtmlScene } from '@effect/ui/html/testing'
import { Locator } from '@effect/ui/testing'
import { IslandEvents } from '@notrecode/web-plugin'
import { assert, describe, it } from 'vitest'
import type { PresenceView, Watcher } from '../src/contracts.ts'
import { readingMarks, toolReadingMarks } from '../src/ui-metadata.ts'
import { Configure, ReadingMarksMessage, ReadingMarksNoDeps, ResolveColors } from '../src/ui/reading-marks.ts'

/**
 * Reading marks in the timeline (M19, D54): each other person's reading place (their `thread` focus on a message) is a
 * 16 px avatar at the right of that message's row, and an agent's is on the tool call it runs (its `tool` focus, from
 * `presence.whereabouts`). Marks are places, not cursors: no caret, no selection. Every row reads the one
 * `presence.changed` stream the header chip follows; the server already masks the focus of a person who hides where
 * they are (`presence.test.ts`), so a row draws only what it is given and never the reader.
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

const changes = Subscription.keyOf('presence-marks', 't1')
const marks = Locator.attr('data-presence', 'marks')
const mark = (participant: string) => Locator.attr('data-mark', participant)
const extra = Locator.attr('data-part', 'presence-extra')

/** A message row's marks, configured for `messageId` and read by `me`. */
const messageRow = (messageId: string) => {
  const s = HtmlScene.start(ReadingMarksNoDeps, {})
  s.resolve(Configure, ReadingMarksMessage.Configured({ threadId: 't1', place: 'message', anchor: messageId, self: 'me' }))
  return s
}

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
    s.subscription(changes, ReadingMarksMessage.Changed({ view: view([me, bea]) }))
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
    first.subscription(changes, ReadingMarksMessage.Changed({ view: view([me, bea]) }))
    second.subscription(changes, ReadingMarksMessage.Changed({ view: view([me, bea]) }))
    first.resolve(ResolveColors, ReadingMarksMessage.Colored({ colors: {} }))
    first.expect(mark('bea')).toExist()
    second.expect(mark('bea')).toBeAbsent()
    const moved = view([me, { ...bea, focus: on('m2') }])
    first.subscription(changes, ReadingMarksMessage.Changed({ view: moved }))
    second.subscription(changes, ReadingMarksMessage.Changed({ view: moved }))
    first.expect(marks).toBeAbsent()
    second.expectHas(ResolveColors.make({ ids: ['bea'] }))
    second.expect(mark('bea')).toHaveAttribute('data-tip', 'Bea is reading here')
  })

  it('draws no mark for the reader, nor for a person who hides where they are, and dims a stale one', () => {
    const s = messageRow('m1')
    // The server sends a hidden person's focus as null: listed in the header, placed nowhere.
    const hidden = watcher({ participant: 'cy', name: 'Cy', focus: null })
    s.subscription(changes, ReadingMarksMessage.Changed({ view: view([me, hidden]) }))
    s.expect(marks).toBeAbsent()
    s.expect(mark('me')).toBeAbsent()
    s.expect(mark('cy')).toBeAbsent()
    // A watcher that stopped heartbeating keeps its place, dimmed, and says it was there.
    s.subscription(changes, ReadingMarksMessage.Changed({ view: view([me, { ...bea, stale: true }]) }))
    s.expect(mark('bea')).toHaveAttribute('data-stale', 'true')
    s.expect(mark('bea')).toHaveAttribute('data-tip', 'Bea was reading here')
  })

  it('stacks several readers of one message, three faces and +N past three', () => {
    const s = messageRow('m1')
    const reader = (participant: string, name: string) => watcher({ participant, name, focus: on('m1') })
    const others = [bea, reader('cy', 'Cy'), reader('dee', 'Dee'), reader('eve', 'Eve'), reader('fay', 'Fay')]
    // One person in two tabs on the same message is one mark.
    s.subscription(changes, ReadingMarksMessage.Changed({ view: view([me, ...others, { ...bea, session: 'web-bea-2' }]) }))
    s.expect(mark('bea')).toExist()
    s.expect(mark('cy')).toExist()
    s.expect(mark('dee')).toExist()
    s.expect(mark('eve')).toBeAbsent()
    s.expect(extra).toHaveText('+2')
    s.expect(extra).toHaveAttribute('data-tip', 'Eve and Fay are reading here')
    s.expect(marks).toHaveAttribute('aria-label', 'Reading here: Bea, Cy, Dee and 2 more')
  })

  it("draws an agent's square on the tool call it runs, from where it works, and a press follows the run", () => {
    const s = HtmlScene.start(ReadingMarksNoDeps, {})
    s.resolve(Configure, ReadingMarksMessage.Configured({ threadId: 't1', place: 'tool', anchor: 'call-2', self: 'me' }))
    s.subscription(changes, ReadingMarksMessage.Changed({ view: view([me, bea, coder]) }))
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
    s.subscription(changes, ReadingMarksMessage.Changed({ view: view([me, bea]) }))
    s.expect(marks).toBeAbsent()
    assert.notInclude(s.subscriptions, where, 'an agent that left is not followed any more')
  })

  it('a message row follows no agent, and a hidden tab follows nothing', () => {
    const s = messageRow('m1')
    s.subscription(changes, ReadingMarksMessage.Changed({ view: view([me, coder]) }))
    assert.notInclude(s.subscriptions, Subscription.keyOf('presence-mark-agent', 'run:r1'))
    assert.include(s.subscriptions, changes)
    s.subscription('visibility', ReadingMarksMessage.Hidden())
    assert.notInclude(s.subscriptions, changes)
    s.subscription('visibility', ReadingMarksMessage.Shown())
    assert.include(s.subscriptions, changes)
  })
})
