import { Popover, PopoverEvents } from '@effect/ui-kit'
import { HtmlScene } from '@effect/ui/html/testing'
import { Locator } from '@effect/ui/testing'
import { UiContribution } from '@notrecode/runtime-contracts/ui'
import { IslandEvents } from '@notrecode/web-plugin'
import { Schema } from 'effect'
import { assert, describe, it } from 'vitest'
import type { PresenceView, Watcher, WatchAnswer } from '../src/contracts.ts'
import { presentCommand } from '../src/ui-metadata.ts'
import { presentEvent } from '../src/ui/present.ts'
import { Announce, PublishPresent, ReadVisibility, ResolveColors, SetVisibility, Watch, WatchingMessage, WatchingNoDeps } from '../src/ui/watching.ts'

/**
 * Present (M12, spotlight) in the watching chip (`src/ui/watching.ts`, page state in `src/ui/present.ts`): everyone else
 * on the thread sees "Sam is presenting · Follow / Ignore" in Sam's colour and is never made to follow (D7); the presenter
 * reads "Presenting · Stop", and Stop or Escape ends it. The lease side is proved in `present.test.ts`, two browsers in
 * `present.system.test.ts`.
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

const lee = watcher({ participant: 'lee', name: 'Lee' })
const sam = watcher({ participant: 'sam', name: 'Sam' })
const samPresenting = { ...sam, presenting: true }

const answer = (watchers: ReadonlyArray<Watcher>): WatchAnswer => ({
  thread: 't1',
  state: 'attended',
  watching: new Set(watchers.map(each => each.participant)).size,
  watchers,
  heartbeatMillis: 15_000,
  ttlMillis: 45_000,
  joined: false,
  self: { participant: 'lee', session: 'web-lee', presenting: false },
})
const view = (watchers: ReadonlyArray<Watcher>): PresenceView => {
  const { joined: _joined, self: _self, ...rest } = answer(watchers)
  return rest
}
const seen = (watchers: ReadonlyArray<Watcher>) => WatchingMessage.Seen({ answer: answer(watchers) })

const sessionOf = (s: { readonly pending: ReadonlyArray<{ readonly command: { readonly name: string; readonly args: unknown } }> }): string => {
  const beat = s.pending.find(each => each.command.name === 'presence-watching/Watch')
  const args = beat?.command.args
  if (typeof args !== 'object' || args === null || !('session' in args) || typeof args.session !== 'string') throw new Error('no heartbeat is pending')
  return args.session
}

const banner = Locator.attr('data-presence', 'presenting')
const presentingSelf = Locator.attr('data-presence', 'presenting-self')
const opened = PopoverEvents.RequestedOpen({ triggerId: 'presence-chip', reason: 'trigger-press' })

describe('present: the banner everyone else sees', () => {
  it('names the presenter in their colour; Follow starts the existing follow, and a page already following sees no banner', () => {
    const s = HtmlScene.start(WatchingNoDeps, {})
    s.resolve(Watch, seen([lee, samPresenting]))
    s.resolve(ResolveColors, WatchingMessage.Colored({ colors: { sam: 'green' } }))
    s.expect(banner).toHaveAttribute('role', 'status')
    s.expect(banner).toHaveAttribute('data-color', 'green')
    s.expect(Locator.attr('data-part', 'present-who')).toHaveText('Sam is presenting')
    // Follow is a follow control: pressing it must not end the follow it starts (`web/follow.ts`).
    s.expect(Locator.attr('data-part', 'present-follow')).toHaveAttribute('data-follow-control', '')
    s.click(Locator.attr('data-part', 'present-follow'))
    s.emitted(IslandEvents.RunCommand({ command: 'presence.follow', input: { participant: 'sam', name: 'Sam', color: 'green' } }))
    s.subscription('following', WatchingMessage.FollowingChanged({ participant: 'sam' }))
    s.expect(banner).toBeAbsent()
  })

  it('names a presenter whose other tab does not present: any of their tabs presenting is enough', () => {
    const s = HtmlScene.start(WatchingNoDeps, {})
    // The presenting tab beat last, so it is listed first; Sam's other, idle tab comes after it.
    s.resolve(Watch, seen([lee, samPresenting, { ...sam, session: 'web-sam-2' }]))
    s.resolve(ResolveColors, WatchingMessage.Colored({ colors: { sam: 'green' } }))
    s.expect(Locator.attr('data-part', 'present-who')).toHaveText('Sam is presenting')
  })

  it('is never forced: Ignore dismisses it for that presentation, and a later presentation asks again', () => {
    const s = HtmlScene.start(WatchingNoDeps, {})
    s.resolve(Watch, seen([lee, samPresenting]))
    s.resolve(ResolveColors, WatchingMessage.Colored({ colors: {} }))
    s.click(Locator.attr('data-part', 'present-ignore'))
    // Nothing runs but the next heartbeat, and nothing is emitted: an unacknowledged emit fails the next step.
    assert.deepStrictEqual(
      s.pending.map(each => each.command.name),
      ['presence-watching/Watch'],
    )
    s.expect(banner).toBeAbsent()
    s.subscription('presence-changes', WatchingMessage.Changed({ view: view([lee, samPresenting]) }))
    s.expect(banner).toBeAbsent()
    // Sam stops (Stop, Escape, hiding where, leaving): the banner goes for everyone; presenting again asks again.
    s.subscription('presence-changes', WatchingMessage.Changed({ view: view([lee, sam]) }))
    s.expect(banner).toBeAbsent()
    s.subscription('presence-changes', WatchingMessage.Changed({ view: view([lee, samPresenting]) }))
    s.expect(Locator.attr('data-part', 'present-who')).toHaveText('Sam is presenting')
  })

  it('Ignore holds while the presenter only steps away: a hidden tab or a lapsed lease is the same presentation', () => {
    const s = HtmlScene.start(WatchingNoDeps, {})
    s.resolve(Watch, seen([lee, samPresenting]))
    s.resolve(ResolveColors, WatchingMessage.Colored({ colors: {} }))
    s.click(Locator.attr('data-part', 'present-ignore'))
    // Sam switches to another app (the tab leaves) and comes back, still presenting: Lee is not asked again.
    s.subscription('presence-changes', WatchingMessage.Changed({ view: view([lee]) }))
    s.subscription('presence-changes', WatchingMessage.Changed({ view: view([lee, samPresenting]) }))
    s.expect(banner).toBeAbsent()
  })

  it('goes for everyone once the presenter stops or leaves', () => {
    const s = HtmlScene.start(WatchingNoDeps, {})
    s.resolve(Watch, seen([lee, samPresenting]))
    s.resolve(ResolveColors, WatchingMessage.Colored({ colors: {} }))
    s.expect(banner).toExist()
    s.subscription('presence-changes', WatchingMessage.Changed({ view: view([lee, sam]) }))
    s.expect(banner).toBeAbsent()
    s.subscription('presence-changes', WatchingMessage.Changed({ view: view([lee, samPresenting]) }))
    s.subscription('presence-changes', WatchingMessage.Changed({ view: view([lee]) }))
    s.expect(banner).toBeAbsent()
  })
})

describe('present: the presenter', () => {
  it('Present in the people list starts it for the page, the lease says so at once, and the header reads Presenting · Stop', () => {
    const s = HtmlScene.start(WatchingNoDeps, {})
    const session = sessionOf(s)
    s.resolve(Watch, seen([lee, sam]))
    s.resolve(ResolveColors, WatchingMessage.Colored({ colors: {} }))
    s.childEmit(Popover, 'presence-list', opened)
    s.resolve(ReadVisibility, WatchingMessage.VisibilityRead({ shareWhere: true }))
    assert.notInclude(s.subscriptions, 'present-escape', 'nothing listens for Escape while nobody presents')
    s.click(Locator.attr('data-part', 'present'))
    s.expectHas(PublishPresent.make({ on: true }))
    s.resolve(PublishPresent, WatchingMessage.PresentingChanged({ on: true }))
    s.expectHas(Announce.make({ session, following: '' }))
    s.expect(presentingSelf).toHaveAttribute('role', 'status')
    s.expect(Locator.attr('data-part', 'present-label')).toHaveText('Presenting')
    s.expect(Locator.attr('data-part', 'present-stop')).toHaveText('Stop')
    s.expect(banner).toBeAbsent()
    assert.include(s.subscriptions, 'present-escape')

    s.click(Locator.attr('data-part', 'present-stop'))
    s.expectHas(PublishPresent.make({ on: false }))
    s.resolve(PublishPresent, WatchingMessage.PresentingChanged({ on: false }))
    s.expect(presentingSelf).toBeAbsent()
    assert.notInclude(s.subscriptions, 'present-escape')
  })

  it('Escape ends it; the palette’s Present reaches every chip of the page, alone on the thread too', () => {
    const s = HtmlScene.start(WatchingNoDeps, {})
    const session = sessionOf(s)
    s.resolve(Watch, seen([lee]))
    s.expect(presentingSelf).toBeAbsent()
    s.subscription('presenting', WatchingMessage.PresentingChanged({ on: true }))
    s.expectHas(Announce.make({ session, following: '' }))
    s.resolve(ReadVisibility, WatchingMessage.VisibilityRead({ shareWhere: true }))
    s.expect(presentingSelf).toExist()
    s.subscription('present-escape', WatchingMessage.PressedPresent({ on: false }))
    s.expectHas(PublishPresent.make({ on: false }))
  })

  it('hiding where ends presenting, and a person hiding where is not offered Present', () => {
    const s = HtmlScene.start(WatchingNoDeps, {})
    s.resolve(Watch, seen([lee, sam]))
    s.resolve(ResolveColors, WatchingMessage.Colored({ colors: {} }))
    s.subscription('presenting', WatchingMessage.PresentingChanged({ on: true }))
    s.resolve(ReadVisibility, WatchingMessage.VisibilityRead({ shareWhere: true }))
    s.childEmit(Popover, 'presence-list', opened)
    s.resolve(Announce, WatchingMessage.Changed({ view: view([lee, sam]) }))
    s.click(Locator.attr('id', 'presence-share-where'))
    s.resolve(SetVisibility, WatchingMessage.VisibilitySet({ shareWhere: false }))
    s.expectHas(PublishPresent.make({ on: false }))
    s.resolve(PublishPresent, WatchingMessage.PresentingChanged({ on: false }))
    s.childEmit(Popover, 'presence-list', opened)
    s.expect(Locator.attr('data-part', 'present')).toHaveAttribute('disabled', '')
  })

  it('the palette’s Present while hiding where does not claim to present: the page stops at once', () => {
    const s = HtmlScene.start(WatchingNoDeps, {})
    s.resolve(Watch, seen([lee, sam]))
    s.resolve(ResolveColors, WatchingMessage.Colored({ colors: {} }))
    // Not read yet: starting asks whether Lee shares where, and a "no" ends it before anyone is told.
    s.subscription('presenting', WatchingMessage.PresentingChanged({ on: true }))
    s.resolve(ReadVisibility, WatchingMessage.VisibilityRead({ shareWhere: false }))
    s.expectHas(PublishPresent.make({ on: false }))
    s.resolve(PublishPresent, WatchingMessage.PresentingChanged({ on: false }))
    s.expect(presentingSelf).toBeAbsent()
    // Known: the press does not turn the page on at all.
    s.subscription('presenting', WatchingMessage.PresentingChanged({ on: true }))
    s.expectHas(PublishPresent.make({ on: false }))
    s.expect(presentingSelf).toBeAbsent()
  })

  it('is a page command the palette lists: Present and Stop presenting, run by a person only', () => {
    const decoded = Schema.decodeUnknownSync(UiContribution)(presentCommand)
    assert.strictEqual(decoded._tag, 'PageCommand')
    assert.deepInclude(presentCommand, { id: 'page.presence.present', authority: 'human', needsThread: true })
    assert.deepStrictEqual(presentCommand.run, { _tag: 'PageEvent', event: presentEvent, input: { on: '{input.on}' } })
    assert.deepStrictEqual(
      presentCommand.palette.map(row => [row.label, row.input]),
      [
        ['Present', { on: true }],
        ['Stop presenting', { on: false }],
      ],
    )
  })
})
