import { HtmlScene } from '@effect/ui/html/testing'
import { Menu, MenuEvents, Popover, PopoverEvents } from '@effect/ui-kit'
import { Locator } from '@effect/ui/testing'
import { assert, describe, it } from '@effect/vitest'
import { IslandEvents } from '@notrecode/web-plugin'
import { Link } from '@notrecode/web-plugin/link'
import { Effect } from 'effect'
import type { PresenceOverview, RowWatcher } from '../src/contracts/views.ts'
import { hereNow, hereNowChip } from '../src/ui-metadata.ts'
import { Configure, HereNowMessage, HereNowNoDeps, narrowQuery, ResolveColors, SetAgents } from '../src/ui/here-now.ts'

/**
 * "Here now" (M17), in the sidebar and on a phone's thread header: who else is where. A row press jumps to their place
 * and follows no one; the row's eye follows. People on the open thread come first, then the active ones, then the idle;
 * agents fold into one row; five rows, then "+N"; a guest is tagged. The server side (only threads the reader can read,
 * never a hidden person, never the reader) is proved in `here.test.ts`; the section draws what the shared overview gives.
 */

const person = (participant: string, name: string, focus: RowWatcher['focus'] = null): RowWatcher => ({
  participant,
  kind: 'human',
  name,
  agent: null,
  focus,
  runId: null,
  activity: null,
})
const agent = (id: string, name: string, runId: string, focus: RowWatcher['focus'] = null): RowWatcher => ({
  participant: `agent:${id}`,
  kind: 'agent',
  name: null,
  agent: { id, name, glyph: '', tone: 2 },
  focus,
  runId,
  activity: 'running',
})
const ada = person('ada', 'Ada Lovelace', { panel: 'thread', anchor: 'm-12' })
const bea = person('bea', 'Bea', { panel: 'replay', anchor: '3' })
const coder = agent('coder', 'notrecode', 'r1', { panel: 'tool', anchor: 'call-7' })

const overviewOf = (threads: PresenceOverview['threads']): PresenceOverview => ({ threads })
// The agent was seen last on "Release notes", so the overview names it first; the section puts people first.
const twoThreads = overviewOf([
  { thread: 't1', title: 'Release notes', watching: 2, watchers: [coder, ada] },
  { thread: 't2', title: 'Billing bug', watching: 1, watchers: [bea] },
])

const section = Locator.attr('data-here-now', 'shown')
const entry = (follow: string) => Locator.attr('data-here', follow)
const row = (follow: string) => Locator.inside(entry(follow), Locator.attr('data-part', 'here-row'))
const eye = (follow: string) => Locator.inside(entry(follow), Locator.attr('data-part', 'here-follow'))
const title = (follow: string) => Locator.inside(entry(follow), Locator.attr('data-part', 'here-thread'))
const place = (follow: string) => Locator.inside(entry(follow), Locator.attr('data-part', 'here-place'))
const guestTag = (follow: string) => Locator.inside(entry(follow), Locator.attr('data-part', 'here-guest'))
const count = Locator.attr('data-part', 'here-count')
const more = Locator.attr('data-part', 'here-more')
const overflow = Locator.attr('data-part', 'here-overflow')
const fewer = Locator.attr('data-part', 'here-fewer')
const agentsRow = Locator.attr('data-part', 'here-agents')
const chip = Locator.attr('data-part', 'here-chip')
const sheet = Locator.attr('data-here-now', 'sheet')

const opens = (threadId: string, title: string) => IslandEvents.RunCommand(Link.command({ command: 'thread.open', input: { threadId, title } }, 'current'))

/** The list's rows, top to bottom, by who each one is (`data-here`). */
const order = (s: HtmlScene.Steps<typeof HereNowNoDeps>) =>
  s.all(Locator.attr('data-here')).map((element: Locator.Node) => String(element.attrs?.['data-here'] ?? element.props?.['data-here']))

/** A scene of the sidebar's section (no `threadId`), the overview drawn and its colours read. */
const sidebar = (overview: PresenceOverview, colors: Record<string, string> = {}) =>
  Effect.gen(function* () {
    const s = yield* HtmlScene.make(HereNowNoDeps, {})
    s.resolve(Configure, HereNowMessage.Placed({ header: false }))
    s.subscription('presence-here', HereNowMessage.Received({ overview }))
    s.resolve(ResolveColors, HereNowMessage.Colored({ colors }))

    return s
  })

describe('the presence "Here now" list', () => {
  it('is a sidebar.sections item, and a pinned thread-header chip after the watching one, both from the here-now island', () => {
    assert.deepStrictEqual(hereNow, {
      _tag: 'SlotItem',
      plugin: 'presence',
      slot: 'sidebar.sections',
      id: 'presence.here-now',
      title: 'Here now',
      source: { _tag: 'Island', module: '@notrecode/presence/ui/here-now' },
    })
    assert.deepStrictEqual(hereNowChip, {
      _tag: 'SlotItem',
      plugin: 'presence',
      slot: 'thread.header.actions',
      id: 'presence.here-now-chip',
      title: 'Here now',
      pinned: true,
      after: ['presence.watching'],
      source: { _tag: 'Island', module: '@notrecode/presence/ui/here-now' },
    })
  })

  it.effect('lists each one with the thread’s title and where they are, and tags a guest', () =>
    Effect.gen(function* () {
      const s = yield* HtmlScene.make(HereNowNoDeps, {})
      s.resolve(Configure, HereNowMessage.Placed({ header: false }))
      // Nobody else is here: the section draws nothing at all.
      s.expect(section).toBeAbsent()
      const guest = person('guest:k3', 'Kim', { panel: 'thread', anchor: null })
      s.subscription(
        'presence-here',
        HereNowMessage.Received({ overview: overviewOf([...twoThreads.threads, { thread: 't3', title: 'Onboarding', watching: 1, watchers: [guest] }]) }),
      )
      s.expectHas(ResolveColors.make({ ids: ['agent:coder', 'ada', 'bea', 'guest:k3'] })).resolve(
        ResolveColors,
        HereNowMessage.Colored({ colors: { ada: 'green' } }),
      )
      s.expect(count).toHaveText('4')
      s.expect(title('ada')).toHaveText('Release notes')
      s.expect(place('bea')).toHaveText('replaying')
      s.expect(place('run:r1')).toHaveText('running')
      s.expect(row('ada')).toHaveAttribute('aria-label', 'Go to Ada Lovelace on Release notes, reading')
      s.expect(Locator.inside(row('ada'), Locator.attr('data-shape', 'circle'))).toHaveAttribute('data-color', 'green')
      s.expect(Locator.inside(row('run:r1'), Locator.attr('data-shape', 'square'))).toHaveText('N')
      // A guest wears the tag, and a screen reader hears it; a teammate does not.
      s.expect(guestTag('guest:k3')).toHaveText('guest')
      s.expect(row('guest:k3')).toHaveAttribute('aria-label', 'Go to Kim (guest) on Onboarding, reading')
      s.expect(guestTag('ada')).toBeAbsent()
      // Everyone left: the section is quiet again.
      s.subscription('presence-here', HereNowMessage.Received({ overview: overviewOf([]) }))
      s.expect(section).toBeAbsent()
    }),
  )

  it.effect('puts people on the open thread first, then the active ones, then the agents, then the idle ones', () =>
    Effect.gen(function* () {
      const idle = person('ivo', 'Ivo')
      const typist: RowWatcher = { ...person('tia', 'Tia'), typing: true }
      const s = yield* sidebar(
        overviewOf([
          // Seen last: an idle one and an agent; the reader's own thread is the second.
          { thread: 't2', title: 'Billing bug', watching: 3, watchers: [idle, coder, bea] },
          { thread: 't1', title: 'Release notes', watching: 2, watchers: [ada, typist] },
        ]),
      )
      s.subscription('shell', HereNowMessage.ReceivedActive({ thread: 't1' }))
      // Ada and Tia are on the open thread; Bea replays elsewhere (active); the agent; Ivo publishes no place (idle).
      assert.deepStrictEqual(order(s), ['ada', 'tia', 'bea', 'run:r1', 'ivo'])
      s.expect(row('ada')).toHaveAttribute('aria-current', 'true')
      // Typing counts as active away from the open thread too.
      s.subscription('shell', HereNowMessage.ReceivedActive({ thread: 't9' }))
      assert.deepStrictEqual(order(s), ['bea', 'ada', 'tia', 'run:r1', 'ivo'])
    }),
  )

  it.effect('a row press jumps to their place and follows no one; the eye follows, in their colour, and stops on a second press', () =>
    Effect.gen(function* () {
      const s = yield* sidebar(twoThreads, { ada: 'green', 'agent:coder': 'ink' })

      // Ada reads message m-12: the jump opens her thread and reveals it.
      s.click(row('ada'))
      s.emitted(opens('t1', 'Release notes'), IslandEvents.RunCommand({ command: 'timeline.message.reveal', input: { messageId: 'm-12' } }))
      // The agent runs tool call call-7: the jump reveals the call.
      s.click(row('run:r1'))
      s.emitted(opens('t1', 'Release notes'), IslandEvents.RunCommand({ command: 'timeline.tool.reveal', input: { callId: 'call-7' } }))
      // Bea replays: a marker is no message, so only her thread opens.
      s.click(row('bea'))
      s.emitted(opens('t2', 'Billing bug'))
      // A modified press opens the thread in a background tab; the reveal would scroll this page, so it is left out.
      s.fire(row('ada'), 'click', { meta: true })
      s.emitted(IslandEvents.RunCommand({ command: 'thread.open', input: { threadId: 't1', title: 'Release notes', newTab: true, background: true } }))

      s.click(eye('ada'))
      s.emitted(
        opens('t1', 'Release notes'),
        IslandEvents.RunCommand({ command: 'presence.follow', input: { participant: 'ada', name: 'Ada Lovelace', color: 'green' } }),
      )
      // An agent is followed by its run (D46), in the colour its participant has: a run id names no profile.
      s.click(eye('run:r1'))
      s.emitted(
        opens('t1', 'Release notes'),
        IslandEvents.RunCommand({ command: 'presence.follow', input: { participant: 'run:r1', name: 'notrecode', color: 'ink' } }),
      )

      // The one the page follows has its eye pressed, and a second press stops following (D42), opening nothing.
      s.subscription('following', HereNowMessage.FollowingChanged({ participant: 'bea' }))
      s.expect(eye('bea')).toHaveAttribute('aria-pressed', 'true')
      s.expect(eye('bea')).toHaveAttribute('aria-label', 'Stop following Bea')
      s.expect(eye('bea')).toHaveAttribute('data-follow-control', '')
      s.expect(eye('ada')).toHaveAttribute('aria-pressed', 'false')
      s.click(eye('bea'))
      s.emitted(IslandEvents.RunCommand({ command: 'presence.unfollow', input: {} }))
    }),
  )

  // M38 (D102): an agent with an identity is followed as itself, from the thread its row names, so its next run is too.
  it.effect('the eye follows an agent by its identity from its row’s thread; a subagent wearing its lead’s identity, by its run', () =>
    Effect.gen(function* () {
      const identity = 'agent:coder@did:key:z6Mkinstall'
      const named: RowWatcher = { ...coder, agent: { id: 'coder', name: 'notrecode', glyph: '', tone: 2, identity } }
      const scout: RowWatcher = {
        ...agent('scout', 'Scout', 'r2'),
        participant: 'run:r2',
        agent: { id: 'scout', name: 'Scout', glyph: '', tone: 2, identity, via: { id: 'coder', name: 'notrecode' } },
      }
      const s = yield* sidebar(overviewOf([{ thread: 't1', title: 'Release notes', watching: 2, watchers: [named, scout, ada] }]), { 'agent:coder': 'ink' })
      s.click(Locator.attr('data-part', 'here-agents'))
      s.click(eye(identity))
      s.emitted(
        opens('t1', 'Release notes'),
        IslandEvents.RunCommand({ command: 'presence.follow', input: { participant: identity, name: 'notrecode', thread: 't1', color: 'ink' } }),
      )
      s.click(eye('run:r2'))
      s.emitted(
        opens('t1', 'Release notes'),
        IslandEvents.RunCommand({ command: 'presence.follow', input: { participant: 'run:r2', name: 'Scout via notrecode' } }),
      )
    }),
  )

  // M38: one agent runs in many threads at once (the default agent does), and its identity is followed from one of them.
  it.effect('an agent followed by its identity from one thread is not followed on its row in another: that eye follows it there', () =>
    Effect.gen(function* () {
      const identity = 'agent:coder@did:key:z6Mkinstall'
      const face = { id: 'coder', name: 'notrecode', glyph: '', tone: 2, identity }
      const inT1: RowWatcher = { ...coder, participant: 'run:r1', agent: face }
      const inT2: RowWatcher = { ...agent('coder', 'notrecode', 'r2'), participant: 'run:r2', agent: face }
      const s = yield* sidebar(
        overviewOf([
          { thread: 't1', title: 'Release notes', watching: 1, watchers: [inT1] },
          { thread: 't2', title: 'Billing bug', watching: 1, watchers: [inT2] },
        ]),
      )
      s.click(agentsRow)
      s.subscription('shell', HereNowMessage.ReceivedActive({ thread: 't1' }))
      s.subscription('following', HereNowMessage.FollowingChanged({ participant: identity }))
      const eyeIn = (thread: string) => Locator.inside(Locator.attr('data-here-thread', thread), Locator.attr('data-part', 'here-follow'))
      s.expect(eyeIn('t1')).toHaveAttribute('aria-pressed', 'true')
      s.expect(eyeIn('t2')).toHaveAttribute('aria-pressed', 'false')
      s.click(eyeIn('t2'))
      s.emitted(
        opens('t2', 'Billing bug'),
        IslandEvents.RunCommand({ command: 'presence.follow', input: { participant: identity, name: 'notrecode', thread: 't2' } }),
      )
      s.click(eyeIn('t1'))
      s.emitted(IslandEvents.RunCommand({ command: 'presence.unfollow', input: {} }))
    }),
  )

  it.effect('folds the agents into one row that opens on a press', () =>
    Effect.gen(function* () {
      const s = yield* sidebar(
        overviewOf([
          { thread: 't1', title: 'Release notes', watching: 3, watchers: [coder, agent('rev', 'reviewer', 'r2'), ada] },
          { thread: 't2', title: 'Billing bug', watching: 1, watchers: [agent('ops', 'ops', 'r3')] },
        ]),
      )
      s.expect(agentsRow).toHaveText(/3 agents running$/)
      s.expect(agentsRow).toHaveAttribute('aria-expanded', 'false')
      s.expect(entry('run:r1')).toBeAbsent()
      s.click(agentsRow)
      s.expect(agentsRow).toHaveAttribute('aria-expanded', 'true')
      assert.deepStrictEqual(order(s), ['ada', 'agents', 'run:r1', 'run:r2', 'run:r3'])
      s.click(eye('run:r2'))
      s.emitted(opens('t1', 'Release notes'), IslandEvents.RunCommand({ command: 'presence.follow', input: { participant: 'run:r2', name: 'reviewer' } }))
      s.click(agentsRow)
      s.expect(entry('run:r1')).toBeAbsent()
    }),
  )

  it.effect('shows five rows, then "+N" counting the rest and the faces the overview left out', () =>
    Effect.gen(function* () {
      const seven = ['a', 'b', 'c', 'd', 'e', 'f', 'g'].map(id => person(id, id.toUpperCase(), { panel: 'thread', anchor: null }))
      const s = yield* sidebar(overviewOf([{ thread: 't1', title: 'Release notes', watching: 9, watchers: seven }]))
      s.expect(count).toHaveText('9')
      assert.deepStrictEqual(order(s), ['a', 'b', 'c', 'd', 'e'])
      // Two rows past the five, and two faces the overview capped.
      s.expect(overflow).toHaveText('+4')
      s.expect(overflow).toHaveAttribute('aria-label', 'Show 4 more')
      s.expect(more).toBeAbsent()
      s.click(overflow)
      assert.deepStrictEqual(order(s), ['a', 'b', 'c', 'd', 'e', 'f', 'g'])
      s.expect(more).toHaveText('+2 more on Release notes')
      s.click(fewer)
      s.expect(entry('f')).toBeAbsent()
      s.expect(overflow).toExist()
    }),
  )

  it.effect('names the message where the page draws the thread, and counts the faces the overview left out', () =>
    Effect.gen(function* () {
      const s = yield* HtmlScene.make(HereNowNoDeps, {})
      s.resolve(Configure, HereNowMessage.Placed({ header: false }))
      s.subscription('shell', HereNowMessage.ReceivedActive({ thread: 't1' }))
      s.subscription(
        'presence-here',
        HereNowMessage.Received({ overview: overviewOf([{ thread: 't1', title: 'Release notes', watching: 5, watchers: [ada] }]) }),
      )
      s.resolve(ResolveColors, HereNowMessage.Colored({ colors: {} }))
      // No page draws m-12 in a scene: the open thread's message is "an earlier message" there, never a stranger's id.
      s.expect(place('ada')).toHaveText('an earlier message')
      // Under five rows the capped faces are named per thread at once.
      s.expect(more).toHaveText('+4 more on Release notes')
      s.expect(count).toHaveText('5')
    }),
  )

  it.effect('gives each island its own ids: the sidebar’s and a header’s are both on the page', () =>
    Effect.gen(function* () {
      const first = yield* sidebar(twoThreads)
      const second = yield* sidebar(twoThreads)
      const head = (s: HtmlScene.Steps<typeof HereNowNoDeps>) => {
        const element = s.all(Locator.attr('aria-controls')).at(0)
        return {
          id: String(element?.attrs?.['id'] ?? element?.props?.['id']),
          controls: String(element?.attrs?.['aria-controls'] ?? element?.props?.['aria-controls']),
        }
      }
      const one = head(first)
      const two = head(second)
      assert.notStrictEqual(one.id, two.id, 'two heads, two ids')
      assert.notStrictEqual(one.controls, two.controls, 'each head controls its own list')
      first.expect(Locator.attr('id', one.controls)).toExist()
      first.expect(section).toHaveAttribute('aria-labelledby', one.id)
    }),
  )

  it.effect('on a phone the thread header’s chip counts everyone and opens the same list in a bottom sheet', () =>
    Effect.gen(function* () {
      const s = yield* HtmlScene.make(HereNowNoDeps, {})
      s.resolve(Configure, HereNowMessage.Placed({ header: true }))
      s.subscription('presence-here', HereNowMessage.Received({ overview: twoThreads }))
      s.resolve(ResolveColors, HereNowMessage.Colored({ colors: {} }))
      // A wide page lists everyone in the sidebar: the header draws nothing.
      s.expect(chip).toBeAbsent()
      s.expect(section).toBeAbsent()
      s.mediaQuery(narrowQuery, true)
      s.expect(chip).toHaveAttribute('aria-label', 'Here now: 3 others')
      s.expect(Locator.inside(chip, count)).toHaveText('3')
      s.expect(sheet).toBeAbsent()
      const trigger = s.all(chip).at(0)
      const triggerId = String(trigger?.attrs?.['id'] ?? trigger?.props?.['id'])
      s.childEmit(Popover, 'here-now-sheet', PopoverEvents.RequestedOpen({ triggerId, reason: 'trigger-press' }))
      s.expect(sheet).toExist()
      s.expect(Locator.inside(sheet, row('ada'))).toExist()
      // A jump from the sheet closes it.
      s.click(Locator.inside(sheet, row('bea')))
      s.emitted(opens('t2', 'Billing bug'))
      s.expect(sheet).toBeAbsent()
      // Nobody else here: the chip goes.
      s.subscription('presence-here', HereNowMessage.Received({ overview: overviewOf([]) }))
      s.expect(chip).toBeAbsent()
    }),
  )

  it.effect('on a phone the chip waits for someone on another thread: this one’s people are the watching stack', () =>
    Effect.gen(function* () {
      const s = yield* HtmlScene.make(HereNowNoDeps, {})
      s.resolve(Configure, HereNowMessage.Placed({ header: true, thread: 't1' }))
      s.mediaQuery(narrowQuery, true)
      s.subscription(
        'presence-here',
        HereNowMessage.Received({ overview: overviewOf([{ thread: 't1', title: 'Release notes', watching: 2, watchers: [coder, ada] }]) }),
      )
      s.resolve(ResolveColors, HereNowMessage.Colored({ colors: {} }))
      s.expect(chip).toBeAbsent()
      // Bea opens another thread: the chip comes back and counts everyone.
      s.subscription('presence-here', HereNowMessage.Received({ overview: twoThreads }))
      s.resolve(ResolveColors, HereNowMessage.Colored({ colors: {} }))
      s.expect(chip).toHaveAttribute('aria-label', 'Here now: 3 others')
    }),
  )

  describe('the reader’s "Agents" choice (M21)', () => {
    const busy = overviewOf([
      { thread: 't1', title: 'Release notes', watching: 3, watchers: [coder, agent('rev', 'reviewer', 'r2'), ada] },
      { thread: 't2', title: 'Billing bug', watching: 1, watchers: [agent('ops', 'ops', 'r3')] },
    ])
    const menuButton = Locator.attr('data-part', 'here-agents-menu')

    it.effect('all lists every agent on its own row, grouped folds them', () =>
      Effect.gen(function* () {
        const s = yield* sidebar({ ...busy, agents: 'all' })
        s.expect(agentsRow).toBeAbsent()
        assert.deepStrictEqual(order(s), ['ada', 'run:r1', 'run:r2', 'run:r3'])
        s.expect(place('run:r1')).toHaveText('running')
        // The same agents, the reader back on grouped: one row again.
        s.subscription('presence-here', HereNowMessage.Received({ overview: { ...busy, agents: 'grouped' } }))
        s.expect(agentsRow).toHaveText(/3 agents running$/)
        s.expect(entry('run:r1')).toBeAbsent()
      }),
    )

    it.effect('the head’s ⋯ menu stores the pick with presence.setVisibility and draws it at once', () =>
      Effect.gen(function* () {
        const s = yield* sidebar(busy)
        s.expect(menuButton).toHaveAttribute('aria-label', 'Here now options')
        s.expect(menuButton).toHaveAttribute('aria-expanded', 'false')
        s.expect(agentsRow).toExist()
        s.childEmit(Menu, 'here-agents', MenuEvents.Picked({ value: 'all' }))
        s.expectHas(SetAgents.make({ agents: 'all', previous: 'grouped' }))
        // Drawn before the server answers: each agent on its own row.
        s.expect(agentsRow).toBeAbsent()
        s.expect(entry('run:r2')).toExist()
        s.resolve(SetAgents, HereNowMessage.AgentsSaved({ agents: 'all' }))
        s.expect(entry('run:r2')).toExist()
        // A refused write answers the choice that holds: the rows fold back.
        s.childEmit(Menu, 'here-agents', MenuEvents.Picked({ value: 'grouped' }))
        s.expectHas(SetAgents.make({ agents: 'grouped', previous: 'all' }))
        s.resolve(SetAgents, HereNowMessage.AgentsSaved({ agents: 'all' }))
        s.expect(agentsRow).toBeAbsent()
        // Hidden: the server's next overview leaves the agents out, so the list is the people alone.
        s.childEmit(Menu, 'here-agents', MenuEvents.Picked({ value: 'hidden' }))
        s.expectHas(SetAgents.make({ agents: 'hidden', previous: 'all' }))
        // Drawn at once too: the agents leave before the server's next overview.
        assert.deepStrictEqual(order(s), ['ada'])
        s.resolve(SetAgents, HereNowMessage.AgentsSaved({ agents: 'hidden' }))
        s.subscription(
          'presence-here',
          HereNowMessage.Received({ overview: { agents: 'hidden', threads: [{ thread: 't1', title: 'Release notes', watching: 1, watchers: [ada] }] } }),
        )
        assert.deepStrictEqual(order(s), ['ada'])
        // An agent waiting for the reader's approval is the one the server keeps, and the list keeps it too.
        const waiting: RowWatcher = { ...agent('ops', 'ops', 'r3'), activity: 'waiting-approval' }
        s.subscription(
          'presence-here',
          HereNowMessage.Received({
            overview: { agents: 'hidden', threads: [{ thread: 't1', title: 'Release notes', watching: 2, watchers: [ada, waiting] }] },
          }),
        )
        assert.deepStrictEqual(order(s), ['ada', 'run:r3'])
        // A pick that is none of the three is ignored.
        s.childEmit(Menu, 'here-agents', MenuEvents.Picked({ value: 'everyone' }))
      }),
    )
  })
})
