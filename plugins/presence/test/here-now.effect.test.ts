import { HtmlScene } from '@effect/ui/html/testing'
import { Locator } from '@effect/ui/testing'
import { assert, describe, it } from '@effect/vitest'
import { IslandEvents } from '@notrecode/web-plugin'
import { Link } from '@notrecode/web-plugin/link'
import { Effect } from 'effect'
import type { PresenceOverview, RowWatcher } from '../src/contracts.ts'
import { hereNow } from '../src/ui-metadata.ts'
import { HereNowMessage, HereNowNoDeps, narrowQuery, ResolveColors } from '../src/ui/here-now.ts'

/**
 * "Here now" under the thread list (M17): each other person, then each agent, with the thread's title and where they
 * are; a press on someone opens their thread and follows them, a press on the title only opens it; a phone folds a long
 * list to its count. The server side (only threads the reader can read, never a hidden person, never the reader) is
 * proved in `here.test.ts`; the section draws what the shared overview gives it.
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
const ada = person('ada', 'Ada Lovelace', { panel: 'thread', anchor: 'm-12' })
const bea = person('bea', 'Bea', { panel: 'replay', anchor: '3' })
const coder: RowWatcher = {
  participant: 'agent:coder',
  kind: 'agent',
  name: null,
  agent: { id: 'coder', name: 'notrecode', glyph: '', tone: 2 },
  focus: null,
  runId: 'r1',
  activity: 'running',
}

const overviewOf = (threads: PresenceOverview['threads']): PresenceOverview => ({ threads })
// The agent was seen last on "Release notes", so the overview names it first; the section puts people first.
const twoThreads = overviewOf([
  { thread: 't1', title: 'Release notes', watching: 2, watchers: [coder, ada] },
  { thread: 't2', title: 'Billing bug', watching: 1, watchers: [bea] },
])

const section = Locator.attr('data-here-now', 'shown')
const entry = (follow: string) => Locator.attr('data-here', follow)
const who = (follow: string) => Locator.inside(entry(follow), Locator.attr('data-part', 'here-who'))
const title = (follow: string) => Locator.inside(entry(follow), Locator.attr('data-part', 'here-thread'))
const place = (follow: string) => Locator.inside(entry(follow), Locator.attr('data-part', 'here-place'))
const count = Locator.attr('data-part', 'here-count')
const folded = Locator.attr('data-part', 'here-folded')
const more = Locator.attr('data-part', 'here-more')

const opens = (threadId: string, title: string) => IslandEvents.RunCommand(Link.command({ command: 'thread.open', input: { threadId, title } }, 'current'))

describe('the presence "Here now" section', () => {
  it('is a sidebar.sections item the page loads from the presence package', () => {
    assert.deepStrictEqual(hereNow, {
      _tag: 'SlotItem',
      plugin: 'presence',
      slot: 'sidebar.sections',
      id: 'presence.here-now',
      title: 'Here now',
      source: { _tag: 'Island', module: '@notrecode/presence/ui/here-now' },
    })
  })

  it.effect('lists people first, then agents, each with the thread’s title and where they are', () =>
    Effect.gen(function* () {
      const s = yield* HtmlScene.make(HereNowNoDeps, {})
      // Nobody else is here: the section draws nothing at all.
      s.expect(section).toBeAbsent()
      s.subscription('presence-here', HereNowMessage.Received({ overview: twoThreads }))
      s.expectHas(ResolveColors.make({ ids: ['agent:coder', 'ada', 'bea'] })).resolve(ResolveColors, HereNowMessage.Colored({ colors: { ada: 'green' } }))
      s.expect(count).toHaveText('3')
      assert.deepStrictEqual(
        s.all(Locator.attr('data-part', 'here-who')).map(element => element.attrs?.['aria-label'] ?? element.props?.['aria-label']),
        ['Follow Ada Lovelace on Release notes, reading', 'Follow Bea on Billing bug, replaying', 'Follow notrecode on Release notes, running'],
        'people before agents; a message is named by its place only where the page draws it',
      )
      s.expect(title('ada')).toHaveText('Release notes')
      s.expect(place('bea')).toHaveText('replaying')
      s.expect(place('run:r1')).toHaveText('running')
      s.expect(Locator.inside(who('ada'), Locator.attr('data-shape', 'circle'))).toHaveAttribute('data-color', 'green')
      s.expect(Locator.inside(who('run:r1'), Locator.attr('data-shape', 'square'))).toHaveText('N')
      // Everyone left: the section is quiet again.
      s.subscription('presence-here', HereNowMessage.Received({ overview: overviewOf([]) }))
      s.expect(section).toBeAbsent()
    }),
  )

  it.effect('a press on someone opens their thread and follows them, a second press stops; a press on the title only opens it', () =>
    Effect.gen(function* () {
      const s = yield* HtmlScene.make(HereNowNoDeps, {})
      s.subscription('presence-here', HereNowMessage.Received({ overview: twoThreads }))
      s.resolve(ResolveColors, HereNowMessage.Colored({ colors: { ada: 'green' } }))

      s.click(who('ada'))
      s.emitted(
        opens('t1', 'Release notes'),
        IslandEvents.RunCommand({ command: 'presence.follow', input: { participant: 'ada', name: 'Ada Lovelace', color: 'green' } }),
      )
      // An agent is followed by its run (D46).
      s.click(who('run:r1'))
      s.emitted(opens('t1', 'Release notes'), IslandEvents.RunCommand({ command: 'presence.follow', input: { participant: 'run:r1', name: 'notrecode' } }))
      s.click(title('bea'))
      s.emitted(opens('t2', 'Billing bug'))

      // The one the page follows is marked, and a second press on them stops following (D42), opening nothing.
      s.subscription('following', HereNowMessage.FollowingChanged({ participant: 'bea' }))
      s.expect(who('bea')).toHaveAttribute('aria-pressed', 'true')
      s.expect(who('ada')).toHaveAttribute('aria-pressed', 'false')
      s.click(who('bea'))
      s.emitted(IslandEvents.RunCommand({ command: 'presence.unfollow', input: {} }))
    }),
  )

  it.effect('names the message where the page draws the thread, and counts the faces the overview left out', () =>
    Effect.gen(function* () {
      const s = yield* HtmlScene.make(HereNowNoDeps, {})
      s.subscription('shell', HereNowMessage.ReceivedActive({ thread: 't1' }))
      s.subscription(
        'presence-here',
        HereNowMessage.Received({ overview: overviewOf([{ thread: 't1', title: 'Release notes', watching: 5, watchers: [ada] }]) }),
      )
      s.resolve(ResolveColors, HereNowMessage.Colored({ colors: {} }))
      s.expect(title('ada')).toHaveAttribute('aria-current', 'true')
      // No page draws m-12 in a scene: the open thread's message is "an earlier message" there, never a stranger's id.
      s.expect(place('ada')).toHaveText('an earlier message')
      s.expect(more).toHaveText('+4 more on Release notes')
      // The head counts everyone here, the four left out included.
      s.expect(count).toHaveText('5')
    }),
  )

  it.effect('on a phone, past three entries the list folds to its count until it is opened', () =>
    Effect.gen(function* () {
      const s = yield* HtmlScene.make(HereNowNoDeps, {})
      s.mediaQuery(narrowQuery, true)
      const many = overviewOf([
        { thread: 't1', title: 'Release notes', watching: 3, watchers: [ada, coder, person('cy', 'Cy')] },
        { thread: 't2', title: 'Billing bug', watching: 1, watchers: [bea] },
      ])
      s.subscription('presence-here', HereNowMessage.Received({ overview: many }))
      s.resolve(ResolveColors, HereNowMessage.Colored({ colors: {} }))
      s.expect(folded).toHaveText('4 others here · Show')
      s.expect(entry('ada')).toBeAbsent()
      s.click(folded)
      s.expect(entry('ada')).toExist()
      s.expect(folded).toBeAbsent()
      // Three or fewer stay listed on a phone.
      s.subscription('presence-here', HereNowMessage.Received({ overview: twoThreads }))
      s.mediaQuery(narrowQuery, false)
      s.mediaQuery(narrowQuery, true)
      s.expect(entry('bea')).toExist()
      s.expect(folded).toBeAbsent()
      // Faces the overview capped still count: one face among six here folds to "6 others".
      s.subscription(
        'presence-here',
        HereNowMessage.Received({ overview: overviewOf([{ thread: 't1', title: 'Release notes', watching: 6, watchers: [ada] }]) }),
      )
      s.expect(folded).toHaveText('6 others here · Show')
    }),
  )
})
