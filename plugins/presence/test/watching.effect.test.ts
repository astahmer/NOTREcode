import { Popover, PopoverEvents } from '@effect/ui-kit'
import { HtmlScene } from '@effect/ui/html/testing'
import { Locator, Story } from '@effect/ui/testing'
import { assert, describe, it } from 'vitest'
import { IslandEvents } from '@notrecode/web-plugin'
import { Identity } from '@notrecode/web-plugin/identity'
import type { Component } from '@effect/ui'
import type { PresenceView, Watcher, WatchAnswer } from '../src/contracts/heartbeat.ts'
import { watchingChip } from '../src/ui-metadata.ts'
import { Announce, Leave, narrowQuery, ReadVisibility, ResolveColors, SetStatus, Watch, WatchingMessage, WatchingNoDeps } from '../src/ui/watching.ts'

/**
 * The watching chip in the thread header (`src/ui/watching.ts`): it heartbeats `presence.watch` at the interval the
 * answer names, follows `presence.changed` between beats, leaves while the tab is hidden, draws the other watchers as one
 * avatar stack whose list follows a person, and asks the page to follow through `RunCommand`. The server side is proved
 * in `presence.test.ts`; the real header in `plugins/presence/test/presence.system.test.ts`.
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

const ada = watcher({ participant: 'ada', name: 'Ada' })
const bea = watcher({ participant: 'bea', name: 'Bea Rivers' })
const coder = watcher({
  participant: 'run:r1',
  kind: 'agent',
  via: 'agent',
  source: 'run',
  runId: 'r1',
  agent: { id: 'coder', name: 'notrecode', glyph: '', tone: 2 },
  activity: 'waiting-approval',
  origin: { machine: 'mac-1', owner: 'you' },
})

const answer = (watchers: ReadonlyArray<Watcher>, heartbeatMillis = 15_000): WatchAnswer => ({
  thread: 't1',
  state: 'attended',
  watching: new Set(watchers.map(each => each.participant)).size,
  watchers,
  heartbeatMillis,
  ttlMillis: 45_000,
  joined: false,
  self: { participant: 'ada', session: 'web-ada', presenting: false },
})

const view = (watchers: ReadonlyArray<Watcher>): PresenceView => {
  const full = answer(watchers)
  return {
    thread: full.thread,
    state: full.state,
    watching: full.watching,
    watchers: full.watchers,
    heartbeatMillis: full.heartbeatMillis,
    ttlMillis: full.ttlMillis,
  }
}

const seen = (watchers: ReadonlyArray<Watcher>, heartbeatMillis?: number) => WatchingMessage.Seen({ answer: answer(watchers, heartbeatMillis), sent: false })

type WatchingModel = Component.Model<typeof WatchingNoDeps>

/** The chip's model now, read through a story that replays the same messages: a scene shows only the view. */
const modelOf = (story: { readonly model: WatchingModel }): WatchingModel => story.model

/** The session this tab beats with, read off the pending heartbeat (a scene shows no model). */
const sessionOf = (s: { readonly pending: ReadonlyArray<{ readonly command: { readonly name: string; readonly args: unknown } }> }): string => {
  const beat = s.pending.find(each => each.command.name === 'presence-watching/Watch' || each.command.name === 'presence-watching/Leave')
  const args = beat?.command.args
  if (typeof args !== 'object' || args === null || !('session' in args) || typeof args.session !== 'string') throw new Error('no heartbeat or leave is pending')
  return args.session
}

const chip = Locator.attr('id', 'presence-chip')
const tiles = Locator.attr('data-shape', 'circle')
const opened = PopoverEvents.RequestedOpen({ triggerId: 'presence-chip', reason: 'trigger-press' })
const status = (value: string) => Locator.attr('data-presence-status', value)
const idle = Locator.attr('id', 'presence-show-idle')
const invisibleMark = Locator.attr('data-presence', 'invisible')

describe('the watching chip', () => {
  it('is declared as an island in the thread header, pinned on a phone', () => {
    assert.deepStrictEqual(watchingChip.source, { _tag: 'Island', module: '@notrecode/presence/ui/watching' })
    assert.strictEqual(watchingChip.slot, 'thread.header.actions')
    assert.isTrue(watchingChip.pinned)
  })

  // The heartbeat never ends while the chip is shown, so every scene is a `start` cursor: the next beat stays pending.
  it('heartbeats at once, then again after the interval the answer names', () => {
    const s = HtmlScene.start(WatchingNoDeps, {})
    const session = sessionOf(s)
    assert.match(session, /^web-[0-9a-f]{16}$/u)
    s.expectExact(Watch.make({ session, delayMillis: 0, following: '' }))
    // Until the first beat answers nobody is known, not nobody watching (golden rule 19).
    s.expect(Locator.attr('data-presence', 'reading')).toExist()
    s.resolve(Watch, seen([ada, bea], 20_000))
    s.expectExact(Watch.make({ session, delayMillis: 20_000, following: '' }), ResolveColors.make({ ids: ['bea'] }))
    s.expect(chip).toHaveAttribute('aria-label', '2 watching: Bea Rivers')
  })

  it('alone on the thread it draws nothing; a refused beat says why, with the step that retries', () => {
    const alone = HtmlScene.start(WatchingNoDeps, {})
    alone.resolve(Watch, seen([ada]))
    alone.expect(Locator.attr('data-presence', 'alone')).toExist()
    alone.expect(chip).toBeAbsent()

    const refused = HtmlScene.start(WatchingNoDeps, {})
    refused.resolve(Watch, WatchingMessage.Failed({ error: 'You cannot read this thread. Reopen the thread to retry.' }))
    refused.expect(Locator.attr('data-presence', 'error')).toHaveAttribute('data-tip', /Reopen the thread to retry\.$/u)
    refused.expectNone()
  })

  it('a live change redraws at once and asks a new face its colour only once', () => {
    const s = HtmlScene.start(WatchingNoDeps, {})
    s.resolve(Watch, seen([ada, bea]))
    s.resolve(ResolveColors, WatchingMessage.Colored({ colors: { bea: 'green' } }))
    s.subscription('presence-changes', WatchingMessage.Changed({ view: view([ada, bea, coder]) }))
    s.expectHas(ResolveColors.make({ ids: ['run:r1'] }))
    s.expect(Locator.attr('data-watcher', 'run:r1')).toExist()
    s.keepPending(ResolveColors)
    s.subscription('presence-changes', WatchingMessage.Changed({ view: view([ada, bea]) }))
    assert.lengthOf(s.pending, 2, 'the next beat and the one colour read for the agent: nobody is asked twice')
    s.expect(Locator.attr('data-watcher', 'run:r1')).toBeAbsent()
    s.expect(Locator.attr('data-watcher', 'bea')).toHaveAttribute('data-color', 'green')
  })

  it('a hidden tab leaves and stops following changes; shown again it watches at once', () => {
    const s = HtmlScene.start(WatchingNoDeps, {})
    const session = sessionOf(s)
    s.resolve(Watch, seen([ada, bea]))
    s.resolve(ResolveColors, WatchingMessage.Colored({ colors: {} }))
    assert.include(s.subscriptions, 'presence-changes')
    s.subscription('visibility', WatchingMessage.Hidden())
    s.expectHas(Leave.make({ session }))
    assert.notInclude(s.subscriptions, 'presence-changes')
    s.resolve(Leave, WatchingMessage.Left())
    s.subscription('visibility', WatchingMessage.Shown())
    s.expectHas(Watch.make({ session, delayMillis: 0, following: '' }))
    assert.include(s.subscriptions, 'presence-changes')
  })

  it('a beat that lands after the tab hid leaves again and schedules nothing', () => {
    const s = HtmlScene.start(WatchingNoDeps, {})
    const session = sessionOf(s)
    s.subscription('visibility', WatchingMessage.Hidden())
    s.resolve(Leave, WatchingMessage.Left())
    s.resolve(Watch, seen([ada, bea]))
    s.expectExact(Leave.make({ session }))
  })

  it('the list names each watcher and where it runs; a row follows, the followed row stops', () => {
    const s = HtmlScene.start(WatchingNoDeps, {})
    const session = sessionOf(s)
    s.resolve(Watch, seen([ada, bea, coder]))
    s.resolve(ResolveColors, WatchingMessage.Colored({ colors: { bea: 'green' } }))
    s.childEmit(Popover, 'presence-list', opened)
    s.expectHas(ReadVisibility.make())
    s.resolve(ReadVisibility, WatchingMessage.VisibilityRead({ shareWhere: true }))
    s.expect(Locator.attr('data-follow', 'ada')).toBeAbsent()
    s.expect(Locator.attr('data-follow', 'run:r1')).toHaveAttribute('aria-label', 'Follow notrecode · on mac-1 · you · waiting for approval')
    s.click(Locator.attr('data-follow', 'bea'))
    s.emitted(IslandEvents.RunCommand({ command: 'presence.follow', input: { participant: 'bea', name: 'Bea Rivers', color: 'green' } }))
    // Nobody, as the mount read it and its first heartbeat told: nothing more to tell.
    const told = s.pending.length
    s.subscription('following', WatchingMessage.FollowingChanged({ participant: '' }))
    assert.lengthOf(s.pending, told)
    s.subscription('following', WatchingMessage.FollowingChanged({ participant: 'bea' }))
    s.expectHas(Announce.make({ session, following: 'bea' }))
    s.expect(Locator.attr('data-watcher', 'bea')).toHaveAttribute('data-followed', 'true')
    s.childEmit(Popover, 'presence-list', opened)
    s.click(Locator.attr('data-follow', 'bea'))
    s.emitted(IslandEvents.RunCommand({ command: 'presence.unfollow', input: {} }))
  })

  it('Visible · Hide where I am · Invisible starts from the server’s answer and writes the choice (M75)', () => {
    const s = HtmlScene.start(WatchingNoDeps, {})
    s.resolve(Watch, seen([ada, bea]))
    s.resolve(ResolveColors, WatchingMessage.Colored({ colors: {} }))
    s.childEmit(Popover, 'presence-list', opened)
    s.expect(Locator.attr('data-part', 'presence-visibility')).toBeAbsent()
    s.resolve(ReadVisibility, WatchingMessage.VisibilityRead({ shareWhere: true, status: 'visible', showIdle: true }))
    s.expect(status('visible')).toHaveAttribute('aria-checked', 'true')
    s.expect(status('hide-where')).toHaveText('Hide where I am')
    s.expect(status('invisible')).toHaveAttribute('aria-checked', 'false')
    s.click(status('hide-where'))
    s.expectHas(SetStatus.make({ status: 'hide-where' }))
    s.resolve(SetStatus, WatchingMessage.VisibilitySet({ shareWhere: false, status: 'hide-where', showIdle: true }))
    s.expect(status('hide-where')).toHaveAttribute('aria-checked', 'true')
    s.click(status('invisible'))
    s.expectHas(SetStatus.make({ status: 'invisible' }))
    s.resolve(SetStatus, WatchingMessage.VisibilitySet({ shareWhere: false, status: 'invisible', showIdle: true }))
    s.expect(status('invisible')).toHaveAttribute('aria-checked', 'true')
    s.expect(idle).toBeAbsent()
  })

  it('a status the server refused goes back to the one it holds, so the header never claims Invisible it is not', () => {
    const s = HtmlScene.start(WatchingNoDeps, {})
    s.resolve(Watch, seen([ada, bea]))
    s.resolve(ResolveColors, WatchingMessage.Colored({ colors: {} }))
    s.childEmit(Popover, 'presence-list', opened)
    s.resolve(ReadVisibility, WatchingMessage.VisibilityRead({ shareWhere: true, status: 'visible', showIdle: true }))
    s.click(status('invisible'))
    s.expectHas(SetStatus.make({ status: 'invisible' }))
    s.resolve(SetStatus, WatchingMessage.VisibilityFailed({ error: 'Presence could not be changed' }))
    s.expect(Locator.attr('data-presence', 'error')).toHaveAttribute('data-tip', 'Presence could not be changed')
    s.resolve(ReadVisibility, WatchingMessage.VisibilityRead({ shareWhere: true, status: 'visible', showIdle: true }))
    s.resolve(Watch, seen([ada, bea]))
    s.childEmit(Popover, 'presence-list', opened)
    s.expect(status('visible')).toHaveAttribute('aria-checked', 'true')
    s.expect(status('invisible')).toHaveAttribute('aria-checked', 'false')
  })

  it('“Show when I’m idle” is on by default and writes the choice alone', () => {
    const s = HtmlScene.start(WatchingNoDeps, {})
    s.resolve(Watch, seen([ada, bea]))
    s.resolve(ResolveColors, WatchingMessage.Colored({ colors: {} }))
    s.childEmit(Popover, 'presence-list', opened)
    s.resolve(ReadVisibility, WatchingMessage.VisibilityRead({ shareWhere: true, status: 'visible', showIdle: true }))
    s.expect(idle).toHaveAttribute('aria-checked', 'true')
    s.click(idle)
    s.expectHas(SetStatus.make({ showIdle: false }))
    s.resolve(SetStatus, WatchingMessage.VisibilitySet({ shareWhere: true, status: 'visible', showIdle: false }))
    s.expect(idle).toHaveAttribute('aria-checked', 'false')
  })

  it('an Invisible reader’s header says so, alone or with others, from the mark the server puts on its own lease', () => {
    const alone = HtmlScene.start(WatchingNoDeps, {})
    alone.resolve(Watch, seen([{ ...ada, invisible: true }]))
    alone.expect(Locator.attr('data-presence', 'alone')).toExist()
    alone.expect(invisibleMark).toHaveText('Invisible')
    const s = HtmlScene.start(WatchingNoDeps, {})
    s.resolve(Watch, seen([{ ...ada, invisible: true }, bea]))
    s.expect(invisibleMark).toExist()
    s.expect(chip).toExist()
    // Visible again on another device: the next view carries no mark, and the word goes.
    s.resolve(ResolveColors, WatchingMessage.Colored({ colors: {} }))
    s.subscription('presence-changes', WatchingMessage.Changed({ view: view([ada, bea]) }))
    s.expect(invisibleMark).toBeAbsent()
  })

  it('a person following the viewer is named beside the stack', () => {
    const s = HtmlScene.start(WatchingNoDeps, {})
    s.resolve(Watch, seen([ada, { ...bea, following: 'ada' }]))
    s.expect(Locator.attr('data-presence', 'followed-by')).toHaveText('Bea Rivers is following you')
  })

  it('past three people the stack shows three faces and +N inside the same button; an agent is a square', () => {
    const s = HtmlScene.start(WatchingNoDeps, {})
    const people = ['bea', 'cy', 'dee', 'eve', 'fay'].map(participant => watcher({ participant, name: participant }))
    s.resolve(Watch, seen([ada, ...people]))
    s.expect(tiles).toHaveCount(3)
    s.expect(Locator.attr('data-part', 'presence-extra')).toHaveText('+2')

    const agent = HtmlScene.start(WatchingNoDeps, {})
    agent.resolve(Watch, seen([ada, coder]))
    agent.expect(Locator.attr('data-watcher', 'run:r1')).toHaveAttribute('data-shape', 'square')
    agent.expect(Locator.attr('data-watcher', 'run:r1')).toHaveAttribute('data-activity', 'waiting-approval')
    agent.expect(Locator.attr('data-watcher', 'run:r1')).toHaveText('N')
  })

  it('crossing the phone width grows the hit area and closes the list', () => {
    const story = Story.start(WatchingNoDeps, {})
    story.resolve(Watch, seen([ada, bea]))
    story.resolve(ResolveColors, WatchingMessage.Colored({ colors: {} }))
    story.send(WatchingMessage.ListOpened())
    story.resolve(ReadVisibility, WatchingMessage.VisibilityRead({ shareWhere: true }))
    story.send(WatchingMessage.WidthChanged({ narrow: true }))
    assert.isTrue(modelOf(story).narrow)
    assert.isFalse(modelOf(story).open)

    // The scene proves the media query is what sends it: the open list closes as the width crosses.
    const s = HtmlScene.start(WatchingNoDeps, {})
    s.resolve(Watch, seen([ada, bea]))
    s.resolve(ResolveColors, WatchingMessage.Colored({ colors: {} }))
    s.childEmit(Popover, 'presence-list', opened)
    s.resolve(ReadVisibility, WatchingMessage.VisibilityRead({ shareWhere: true }))
    s.expect(chip).toHaveAttribute('aria-expanded', 'true')
    s.mediaQuery(narrowQuery, true)
    s.expect(chip).toHaveAttribute('aria-expanded', 'false')
  })

  it('two chips keep their own session, list and visibility: changing one leaves the other untouched', () => {
    const first = HtmlScene.start(WatchingNoDeps, {})
    const second = HtmlScene.start(WatchingNoDeps, {})
    assert.notStrictEqual(sessionOf(first), sessionOf(second), 'two tabs are two leases of one person')
    first.resolve(Watch, seen([ada, bea]))
    first.resolve(ResolveColors, WatchingMessage.Colored({ colors: {} }))
    second.resolve(Watch, seen([ada, bea]))
    second.resolve(ResolveColors, WatchingMessage.Colored({ colors: {} }))

    first.childEmit(Popover, 'presence-list', opened)
    first.resolve(ReadVisibility, WatchingMessage.VisibilityRead({ shareWhere: true }))
    first.subscription('following', WatchingMessage.FollowingChanged({ participant: 'bea' }))
    first.expect(Locator.attr('data-follow', 'bea')).toHaveAttribute('aria-pressed', 'true')
    second.expect(chip).toHaveAttribute('aria-expanded', 'false')
    second.expect(Locator.attr('data-followed', 'true')).toBeAbsent()
    second.expect(Locator.attr('data-follow', 'bea')).toBeAbsent()

    const secondSession = sessionOf(second)
    second.subscription('visibility', WatchingMessage.Hidden())
    second.expectHas(Leave.make({ session: secondSession }))
    first.expect(chip).toHaveAttribute('aria-expanded', 'true')
    assert.include(first.subscriptions, 'presence-changes')
  })

  it('tells where this tab is once its scroll rests, not at the next heartbeat; a hidden tab tells nothing (M19)', () => {
    const s = HtmlScene.start(WatchingNoDeps, {})
    const session = sessionOf(s)
    s.resolve(Watch, seen([ada, bea]))
    s.resolve(ResolveColors, WatchingMessage.Colored({ colors: {} }))
    assert.include(s.subscriptions, 'place-settles')
    s.subscription('place-settles', WatchingMessage.PlaceSettled())
    s.expectHas(Announce.make({ session, following: '' }))
    s.subscription('visibility', WatchingMessage.Hidden())
    assert.notInclude(s.subscriptions, 'place-settles')
  })
})

// M35: one agent looks the same everywhere, and a subagent run wears its lead's face, its tip saying via whom.
describe('an agent’s face in the header stack', () => {
  const identity = 'agent:didi@did:key:z6Mkinstall'
  const lead = watcher({
    participant: 'run:r-lead',
    kind: 'agent',
    via: 'agent',
    source: 'run',
    runId: 'r-lead',
    agent: { id: 'didi', name: 'Didi', glyph: '', tone: null, identity },
  })
  const scout = watcher({
    participant: 'run:r-scout',
    kind: 'agent',
    via: 'agent',
    source: 'run',
    runId: 'r-scout',
    agent: { id: 'scout', name: 'Scout', glyph: '', tone: null, identity, via: { id: 'didi', name: 'Didi' } },
  })

  it('names its identity, and a subagent wears its lead’s letter and tone with "via" in its name', () => {
    const s = HtmlScene.start(WatchingNoDeps, {})
    s.resolve(Watch, seen([ada, lead, scout]))
    const leadTile = Locator.attr('data-watcher', 'run:r-lead')
    const scoutTile = Locator.attr('data-watcher', 'run:r-scout')
    s.expect(leadTile).toHaveAttribute('data-agent-identity', identity)
    s.expect(scoutTile).toHaveAttribute('data-agent-identity', identity)
    s.expect(scoutTile).toHaveText('D')
    s.expect(leadTile).toHaveText('D')
    // Neither chose a tone: both take the slot the lead's id hashes to, as the agent directory paints its tile.
    s.expect(leadTile).toHaveAttribute('data-tone', String(Identity.tone('didi')))
    s.expect(scoutTile).toHaveAttribute('data-tone', String(Identity.tone('didi')))
    s.expect(chip).toHaveAttribute('aria-label', /Scout via Didi/u)
  })

  // M38 (D102): following an agent binds to the agent, not one of its runs, from the thread it is followed in.
  it('a press follows the agent by its identity from this thread; a subagent, wearing its lead’s identity, by its own run', () => {
    const s = HtmlScene.start(WatchingNoDeps, {})
    s.resolve(Watch, seen([ada, lead, scout]))
    s.resolve(ResolveColors, WatchingMessage.Colored({ colors: {} }))
    s.childEmit(Popover, 'presence-list', opened)
    s.resolve(ReadVisibility, WatchingMessage.VisibilityRead({ shareWhere: true }))
    s.click(Locator.attr('data-follow', identity))
    s.emitted(IslandEvents.RunCommand({ command: 'presence.follow', input: { participant: identity, name: 'Didi', thread: 't1' } }))
    s.subscription('following', WatchingMessage.FollowingChanged({ participant: identity }))
    s.expect(Locator.attr('data-watcher', 'run:r-lead')).toHaveAttribute('data-followed', 'true')
    s.childEmit(Popover, 'presence-list', opened)
    s.expect(Locator.attr('data-follow', identity)).toHaveAttribute('aria-pressed', 'true')
    s.expect(Locator.attr('data-follow', 'run:r-scout')).toHaveAttribute('aria-pressed', 'false')
    s.click(Locator.attr('data-follow', 'run:r-scout'))
    s.emitted(IslandEvents.RunCommand({ command: 'presence.follow', input: { participant: 'run:r-scout', name: 'Scout via Didi' } }))
  })
})
