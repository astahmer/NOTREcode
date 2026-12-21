import { Popover, PopoverEvents } from '@effect/ui-kit'
import { HtmlScene } from '@effect/ui/html/testing'
import { Subscription } from '@effect/ui'
import { Locator } from '@effect/ui/testing'
import { UiContribution } from '@notrecode/runtime-contracts/ui-contribution'
import { IslandEvents } from '@notrecode/web-plugin'
import { Schema } from 'effect'
import { assert, describe, it } from 'vitest'
import type { PresenceView, Watcher, WatchAnswer } from '../src/contracts/heartbeat.ts'
import { presentCommand } from '../src/ui-metadata.ts'
import { type PresentBarState, presentEvent } from '../src/ui/present.ts'
import { Announce, PublishPresent, ReadVisibility, ResolveColors, SetStatus, TakeOver, Watch, WatchingMessage, WatchingNoDeps } from '../src/ui/watching.ts'

/**
 * Present (M12, spotlight) in the watching chip (`src/ui/watching.ts`, page state in `src/ui/present.ts`): the chip says
 * which bar its thread draws under the header (`present-bar`, drawn by `present-bar.ts`, proved in
 * `present-bar.effect.test.ts`) and hears the bar's presses (`present-bar-presses`). Everyone else on the thread is offered
 * "Sam is presenting · Follow / Ignore" in Sam's colour and is never made to follow (D7); the presenter reads
 * "Presenting · N following · Stop"; a Present while someone else presents asks "Take over from Sam?"; after 8 s the bar
 * shrinks to a chip in the header. The lease side is proved in `present.test.ts`, two browsers in `present.system.test.ts`.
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

const answer = (watchers: ReadonlyArray<Watcher>, self: { readonly participant?: string; readonly presenting?: boolean } = {}): WatchAnswer => ({
  thread: 't1',
  state: 'attended',
  watching: new Set(watchers.map(each => each.participant)).size,
  watchers,
  heartbeatMillis: 15_000,
  ttlMillis: 45_000,
  joined: false,
  self: { participant: self.participant ?? 'lee', session: 'web-lee', presenting: self.presenting ?? false },
})
const view = (watchers: ReadonlyArray<Watcher>): PresenceView => {
  const { joined: _joined, self: _self, ...rest } = answer(watchers)
  return rest
}
const seen = (watchers: ReadonlyArray<Watcher>) => WatchingMessage.Seen({ answer: answer(watchers), sent: false })

const sessionOf = (s: { readonly pending: ReadonlyArray<{ readonly command: { readonly name: string; readonly args: unknown } }> }): string => {
  const beat = s.pending.find(each => each.command.name === 'presence-watching/Watch')
  const args = beat?.command.args
  if (typeof args !== 'object' || args === null || !('session' in args) || typeof args.session !== 'string') throw new Error('no heartbeat is pending')
  return args.session
}

/** The subscription that draws one bar under the header (its key carries the bar it draws). */
const barKey = (bar: PresentBarState | null) => Subscription.keyOf('present-bar', [JSON.stringify(bar)])
const viewerBar = (who: string, color: string, following = 0): PresentBarState => ({ role: 'viewer', who, color, following })
const presenterBar = (following: number, color = ''): PresentBarState => ({ role: 'presenter', who: '', color, following })
const askBar = (who: string, color: string): PresentBarState => ({ role: 'ask', who, color, following: 0 })
const press = (pressed: 'follow' | 'ignore' | 'stop' | 'take-over' | 'cancel') => WatchingMessage.PressedBar({ press: pressed })
const hasBar = (s: { readonly subscriptions: ReadonlyArray<string> }, bar: PresentBarState | null) =>
  assert.include(s.subscriptions, barKey(bar), `the bar should be ${JSON.stringify(bar)}; subscriptions: ${s.subscriptions.join(', ')}`)

const chip = Locator.attr('data-presence', 'present-chip')
const opened = PopoverEvents.RequestedOpen({ triggerId: 'presence-chip', reason: 'trigger-press' })

/** A scene where Lee presents, confirmed by the server; `others` are on the thread with Lee's own lease. */
const presenting = (others: ReadonlyArray<Watcher>) => {
  const s = HtmlScene.start(WatchingNoDeps, {})
  const session = sessionOf(s)
  const own = { ...lee, session }
  s.resolve(Watch, seen([own, ...others]))
  s.resolve(ResolveColors, WatchingMessage.Colored({ colors: {} }))
  s.subscription('presenting', WatchingMessage.PresentingChanged({ on: true }))
  s.resolve(ReadVisibility, WatchingMessage.VisibilityRead({ shareWhere: true }))
  const mine = { ...own, presenting: true }
  s.resolve(Announce, WatchingMessage.Announced({ answer: answer([mine, ...others], { presenting: true }), sent: true, takeOver: false }))
  return { s, session, own, mine }
}

describe('present: the bar everyone else sees', () => {
  it('names the presenter in their colour; Follow starts the existing follow, and a page already following sees no bar', () => {
    const s = HtmlScene.start(WatchingNoDeps, {})
    s.resolve(Watch, seen([lee, samPresenting]))
    s.resolve(ResolveColors, WatchingMessage.Colored({ colors: { sam: 'green' } }))
    hasBar(s, viewerBar('Sam', 'green'))
    s.subscription('present-bar-presses', press('follow'))
    s.emitted(IslandEvents.RunCommand({ command: 'presence.follow', input: { participant: 'sam', name: 'Sam', color: 'green' } }))
    s.subscription('following', WatchingMessage.FollowingChanged({ participant: 'sam' }))
    hasBar(s, null)
    s.expect(chip).toBeAbsent()
  })

  it('names a presenter whose other tab does not present: any of their tabs presenting is enough', () => {
    const s = HtmlScene.start(WatchingNoDeps, {})
    // The presenting tab beat last, so it is listed first; Sam's other, idle tab comes after it.
    s.resolve(Watch, seen([lee, samPresenting, { ...sam, session: 'web-sam-2' }]))
    s.resolve(ResolveColors, WatchingMessage.Colored({ colors: { sam: 'green' } }))
    hasBar(s, viewerBar('Sam', 'green'))
  })

  it('is never forced: Ignore dismisses it for that presentation, and a later presentation asks again', () => {
    const s = HtmlScene.start(WatchingNoDeps, {})
    s.resolve(Watch, seen([lee, samPresenting]))
    s.resolve(ResolveColors, WatchingMessage.Colored({ colors: {} }))
    s.subscription('present-bar-presses', press('ignore'))
    // Nothing runs but the next heartbeat, and nothing is emitted: an unacknowledged emit fails the next step.
    assert.deepStrictEqual(
      s.pending.map(each => each.command.name),
      ['presence-watching/Watch'],
    )
    hasBar(s, null)
    s.subscription('presence-changes', WatchingMessage.Changed({ view: view([lee, samPresenting]) }))
    hasBar(s, null)
    // Sam stops (Stop, Escape, hiding where, leaving): the bar goes for everyone; presenting again asks again.
    s.subscription('presence-changes', WatchingMessage.Changed({ view: view([lee, sam]) }))
    hasBar(s, null)
    s.subscription('presence-changes', WatchingMessage.Changed({ view: view([lee, samPresenting]) }))
    hasBar(s, viewerBar('Sam', ''))
  })

  it('Ignore holds while the presenter only steps away: a hidden tab or a lapsed lease is the same presentation', () => {
    const s = HtmlScene.start(WatchingNoDeps, {})
    s.resolve(Watch, seen([lee, samPresenting]))
    s.resolve(ResolveColors, WatchingMessage.Colored({ colors: {} }))
    s.subscription('present-bar-presses', press('ignore'))
    // Sam switches to another app (the tab leaves) and comes back, still presenting: Lee is not asked again.
    s.subscription('presence-changes', WatchingMessage.Changed({ view: view([lee]) }))
    s.subscription('presence-changes', WatchingMessage.Changed({ view: view([lee, samPresenting]) }))
    hasBar(s, null)
    s.expect(chip).toBeAbsent()
  })

  it('goes for everyone once the presenter stops or leaves', () => {
    const s = HtmlScene.start(WatchingNoDeps, {})
    s.resolve(Watch, seen([lee, samPresenting]))
    s.resolve(ResolveColors, WatchingMessage.Colored({ colors: {} }))
    hasBar(s, viewerBar('Sam', ''))
    s.subscription('presence-changes', WatchingMessage.Changed({ view: view([lee, sam]) }))
    hasBar(s, null)
    s.subscription('presence-changes', WatchingMessage.Changed({ view: view([lee, samPresenting]) }))
    s.subscription('presence-changes', WatchingMessage.Changed({ view: view([lee]) }))
    hasBar(s, null)
  })

  it('after 8 s shrinks to a chip in the header in the presenter’s colour, with Follow and Ignore; the next presentation starts as a bar', () => {
    const s = HtmlScene.start(WatchingNoDeps, {})
    s.resolve(Watch, seen([lee, samPresenting]))
    s.resolve(ResolveColors, WatchingMessage.Colored({ colors: { sam: 'green' } }))
    s.expect(chip).toBeAbsent()
    const collapse = Subscription.keyOf('present-collapse', ['viewer:sam'])
    assert.include(s.subscriptions, collapse)
    s.subscription(collapse, WatchingMessage.Collapsed({ key: 'viewer:sam' }))
    hasBar(s, null)
    assert.notInclude(s.subscriptions, collapse, 'it shrinks once per presentation')
    s.expect(chip).toHaveAttribute('data-color', 'green')
    s.expect(chip).toHaveAttribute('data-role', 'viewer')
    s.expect(chip).toHaveAttribute('role', 'status')
    s.expect(Locator.attr('data-part', 'present-who')).toHaveText('Sam')
    s.expect(Locator.attr('data-part', 'present-follow')).toHaveAttribute('data-follow-control', '')
    s.expect(Locator.attr('data-part', 'present-ignore')).toHaveAttribute('aria-label', 'Ignore Sam’s presentation')
    s.click(Locator.attr('data-part', 'present-follow'))
    s.emitted(IslandEvents.RunCommand({ command: 'presence.follow', input: { participant: 'sam', name: 'Sam', color: 'green' } }))

    // Sam stops: the chip goes, and Sam's next presentation is a bar again, not a chip.
    s.subscription('presence-changes', WatchingMessage.Changed({ view: view([lee, sam]) }))
    s.expect(chip).toBeAbsent()
    s.subscription('present-uncollapse', WatchingMessage.Collapsed({ key: '' }))
    s.subscription('presence-changes', WatchingMessage.Changed({ view: view([lee, samPresenting]) }))
    hasBar(s, viewerBar('Sam', 'green'))
    s.expect(chip).toBeAbsent()
  })

  it('the shrunk chip’s Ignore dismisses that presentation too', () => {
    const s = HtmlScene.start(WatchingNoDeps, {})
    s.resolve(Watch, seen([lee, samPresenting]))
    s.resolve(ResolveColors, WatchingMessage.Colored({ colors: {} }))
    s.subscription(Subscription.keyOf('present-collapse', ['viewer:sam']), WatchingMessage.Collapsed({ key: 'viewer:sam' }))
    s.click(Locator.attr('data-part', 'present-ignore'))
    s.expect(chip).toBeAbsent()
    hasBar(s, null)
  })

  it('at phone width the shrunk chip keeps Follow and Ignore in the presenter’s colour and names Sam for a screen reader', () => {
    const s = HtmlScene.start(WatchingNoDeps, {})
    s.resolve(Watch, seen([lee, samPresenting]))
    s.resolve(ResolveColors, WatchingMessage.Colored({ colors: { sam: 'green' } }))
    s.mediaQuery('(max-width: 767px)', true)
    s.subscription(Subscription.keyOf('present-collapse', ['viewer:sam']), WatchingMessage.Collapsed({ key: 'viewer:sam' }))
    // The header's room beside the title is small: the name gives way, the presses and the colour stay.
    s.expect(chip).toHaveAttribute('data-color', 'green')
    s.expect(chip).toHaveAttribute('aria-label', 'Sam is presenting')
    s.expect(Locator.attr('data-part', 'present-who')).toBeAbsent()
    s.expect(Locator.attr('data-part', 'present-follow')).toHaveAttribute('aria-label', 'Follow Sam')
    s.expect(Locator.attr('data-part', 'present-ignore')).toHaveAttribute('aria-label', 'Ignore Sam’s presentation')
  })
})

describe('present: followers stop when the presenter stops (Figma)', () => {
  it('a follower of Sam stops following once Sam stops presenting, but not while Sam only steps away', () => {
    const s = HtmlScene.start(WatchingNoDeps, {})
    s.resolve(Watch, seen([lee, samPresenting]))
    s.resolve(ResolveColors, WatchingMessage.Colored({ colors: {} }))
    s.subscription('following', WatchingMessage.FollowingChanged({ participant: 'sam' }))
    // Sam's tab hides (the lease leaves): the presentation goes on, and so does the follow.
    s.subscription('presence-changes', WatchingMessage.Changed({ view: view([lee]) }))
    s.subscription('presence-changes', WatchingMessage.Changed({ view: view([lee, samPresenting]) }))
    // Nothing was emitted: an unacknowledged emit fails the next step. Sam presses Stop: Sam is still here, no longer presenting, and Lee's follow ends with it.
    s.subscription('presence-changes', WatchingMessage.Changed({ view: view([lee, sam]) }))
    s.emitted(IslandEvents.RunCommand({ command: 'presence.unfollow', input: {} }))
  })

  it('a page following someone who is not presenting is left alone', () => {
    const s = HtmlScene.start(WatchingNoDeps, {})
    s.resolve(Watch, seen([lee, sam]))
    s.resolve(ResolveColors, WatchingMessage.Colored({ colors: {} }))
    s.subscription('following', WatchingMessage.FollowingChanged({ participant: 'sam' }))
    s.subscription('presence-changes', WatchingMessage.Changed({ view: view([lee, { ...sam, focus: { panel: 'thread', anchor: 'm2' } }]) }))
    // An unacknowledged emit would fail this step.
    s.subscription('presence-changes', WatchingMessage.Changed({ view: view([lee, sam]) }))
  })
})

describe('present: the presenter', () => {
  it('Present in the people list starts it for the page; the bar reads Presenting · N following · Stop, and Stop ends it', () => {
    const s = HtmlScene.start(WatchingNoDeps, {})
    const session = sessionOf(s)
    s.resolve(Watch, seen([lee, { ...sam, following: 'lee' }]))
    s.resolve(ResolveColors, WatchingMessage.Colored({ colors: { lee: 'cobalt' } }))
    s.expect(Locator.attr('data-presence', 'followed-by')).toHaveText('Sam is following you')
    s.childEmit(Popover, 'presence-list', opened)
    s.resolve(ReadVisibility, WatchingMessage.VisibilityRead({ shareWhere: true }))
    assert.notInclude(s.subscriptions, 'present-escape', 'nothing listens for Escape while nobody presents')
    s.click(Locator.attr('data-part', 'present'))
    s.expectHas(PublishPresent.make({ on: true }))
    s.resolve(PublishPresent, WatchingMessage.PresentingChanged({ on: true }))
    s.expectHas(Announce.make({ session, following: '' }))
    hasBar(s, presenterBar(1, 'cobalt'))
    // The bar says who follows; the header does not say it twice.
    s.expect(Locator.attr('data-presence', 'followed-by')).toBeAbsent()
    assert.include(s.subscriptions, 'present-escape')

    s.subscription('present-bar-presses', press('stop'))
    s.expectHas(PublishPresent.make({ on: false }))
    s.resolve(PublishPresent, WatchingMessage.PresentingChanged({ on: false }))
    hasBar(s, null)
    assert.notInclude(s.subscriptions, 'present-escape')
  })

  it('counts each follower once, and the shrunk chip keeps N following and a Stop in sight', () => {
    const bea = watcher({ participant: 'bea', name: 'Bea', following: 'lee' })
    const { s } = presenting([{ ...sam, following: 'lee' }, { ...sam, session: 'web-sam-2', following: 'lee' }, bea])
    hasBar(s, presenterBar(2))
    s.subscription(Subscription.keyOf('present-collapse', ['presenter']), WatchingMessage.Collapsed({ key: 'presenter' }))
    hasBar(s, null)
    s.expect(chip).toHaveAttribute('data-role', 'presenter')
    s.expect(Locator.attr('data-part', 'present-count')).toHaveText('2 following')
    s.expect(Locator.attr('data-part', 'present-stop')).toHaveAttribute('aria-label', 'Stop presenting')
    s.click(Locator.attr('data-part', 'present-stop'))
    s.expectHas(PublishPresent.make({ on: false }))
  })

  it('at phone width the shrunk chip keeps the count and Stop, and reads "Presenting, N following" to a screen reader', () => {
    const { s } = presenting([{ ...sam, following: 'lee' }])
    s.mediaQuery('(max-width: 767px)', true)
    s.subscription(Subscription.keyOf('present-collapse', ['presenter']), WatchingMessage.Collapsed({ key: 'presenter' }))
    s.expect(chip).toHaveAttribute('aria-label', 'Presenting, 1 following')
    s.expect(Locator.attr('data-part', 'present-count')).toHaveText('1')
    s.expect(Locator.attr('data-part', 'present-stop')).toHaveText('Stop')
  })

  it('Escape ends it; the palette’s Present reaches every chip of the page, alone on the thread too', () => {
    const s = HtmlScene.start(WatchingNoDeps, {})
    const session = sessionOf(s)
    s.resolve(Watch, seen([lee]))
    hasBar(s, null)
    s.subscription('presenting', WatchingMessage.PresentingChanged({ on: true }))
    s.expectHas(Announce.make({ session, following: '' }))
    s.resolve(ReadVisibility, WatchingMessage.VisibilityRead({ shareWhere: true }))
    hasBar(s, presenterBar(0))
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
    s.click(Locator.attr('data-presence-status', 'hide-where'))
    s.resolve(SetStatus, WatchingMessage.VisibilitySet({ shareWhere: false, status: 'hide-where' }))
    s.expectHas(PublishPresent.make({ on: false }))
    s.resolve(PublishPresent, WatchingMessage.PresentingChanged({ on: false }))
    s.childEmit(Popover, 'presence-list', opened)
    s.expect(Locator.attr('data-part', 'present')).toHaveAttribute('disabled', '')
  })

  it('hiding where in another tab ends this tab’s presentation: the server refuses it and the page stops', () => {
    const { s, own } = presenting([sam])
    // The other tab hid where Lee is: this tab's next beat says it presents, and the server answers that it does not.
    s.resolve(Watch, WatchingMessage.Seen({ answer: answer([own, sam]), sent: true }))
    s.expectHas(PublishPresent.make({ on: false }))
    s.resolve(PublishPresent, WatchingMessage.PresentingChanged({ on: false }))
    hasBar(s, null)
  })

  it('a page that never was granted, with nobody else presenting, stops rather than claim it presents', () => {
    const s = HtmlScene.start(WatchingNoDeps, {})
    s.resolve(Watch, seen([lee, sam]))
    s.resolve(ResolveColors, WatchingMessage.Colored({ colors: {} }))
    s.subscription('presenting', WatchingMessage.PresentingChanged({ on: true }))
    s.resolve(ReadVisibility, WatchingMessage.VisibilityRead({ shareWhere: true }))
    s.resolve(Announce, WatchingMessage.Announced({ answer: answer([lee, sam]), sent: true, takeOver: false }))
    s.expectHas(PublishPresent.make({ on: false }))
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
    hasBar(s, null)
    // Known: the press does not turn the page on at all.
    s.subscription('presenting', WatchingMessage.PresentingChanged({ on: true }))
    s.expectHas(PublishPresent.make({ on: false }))
    hasBar(s, null)
  })

  it('a guest can follow a presentation but is not offered Present', () => {
    const guest = watcher({ participant: 'guest:ana', name: 'Ana' })
    const s = HtmlScene.start(WatchingNoDeps, {})
    s.resolve(Watch, WatchingMessage.Seen({ answer: answer([guest, samPresenting], { participant: 'guest:ana' }), sent: false }))
    s.resolve(ResolveColors, WatchingMessage.Colored({ colors: {} }))
    hasBar(s, viewerBar('Sam', ''))
    s.childEmit(Popover, 'presence-list', opened)
    s.expect(Locator.attr('data-part', 'present')).toBeAbsent()
    s.expect(Locator.attr('data-follow', 'sam')).toExist()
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

describe('present: one presenter per thread', () => {
  it('Present while Sam presents asks "Take over from Sam?" first; Take over ends Sam’s and starts this one', () => {
    const s = HtmlScene.start(WatchingNoDeps, {})
    const session = sessionOf(s)
    s.resolve(Watch, seen([{ ...lee, session }, samPresenting]))
    s.resolve(ResolveColors, WatchingMessage.Colored({ colors: { sam: 'green' } }))
    s.childEmit(Popover, 'presence-list', opened)
    s.resolve(ReadVisibility, WatchingMessage.VisibilityRead({ shareWhere: true }))
    s.click(Locator.attr('data-part', 'present'))
    // Nothing is published yet: the question waits for an answer, and never shrinks.
    assert.deepStrictEqual(
      s.pending.map(each => each.command.name),
      ['presence-watching/Watch'],
    )
    hasBar(s, askBar('Sam', 'green'))
    assert.notInclude(
      s.subscriptions.map(key => key.split(':')[0]),
      'present-collapse',
    )

    s.subscription('present-bar-presses', press('take-over'))
    s.expectHas(PublishPresent.make({ on: true }))
    s.resolve(PublishPresent, WatchingMessage.PresentingChanged({ on: true }))
    s.expectHas(TakeOver.make({ session, following: '' }))
    s.resolve(
      TakeOver,
      WatchingMessage.Announced({ answer: answer([{ ...lee, session, presenting: true }, sam], { presenting: true }), sent: true, takeOver: true }),
    )
    hasBar(s, presenterBar(0))
  })

  it('Cancel leaves Sam presenting and brings Sam’s bar back', () => {
    const s = HtmlScene.start(WatchingNoDeps, {})
    s.resolve(Watch, seen([lee, samPresenting]))
    s.resolve(ResolveColors, WatchingMessage.Colored({ colors: {} }))
    s.childEmit(Popover, 'presence-list', opened)
    s.resolve(ReadVisibility, WatchingMessage.VisibilityRead({ shareWhere: true }))
    s.click(Locator.attr('data-part', 'present'))
    hasBar(s, askBar('Sam', ''))
    s.subscription('present-bar-presses', press('cancel'))
    hasBar(s, viewerBar('Sam', ''))
    assert.deepStrictEqual(
      s.pending.map(each => each.command.name),
      ['presence-watching/Watch'],
    )
  })

  it('the palette’s Present while Sam presents asks too; the server’s refusal keeps asking, and Cancel stops the page', () => {
    const s = HtmlScene.start(WatchingNoDeps, {})
    s.resolve(Watch, seen([lee, samPresenting]))
    s.resolve(ResolveColors, WatchingMessage.Colored({ colors: {} }))
    s.subscription('presenting', WatchingMessage.PresentingChanged({ on: true }))
    s.resolve(ReadVisibility, WatchingMessage.VisibilityRead({ shareWhere: true }))
    s.resolve(Announce, WatchingMessage.Announced({ answer: answer([lee, samPresenting]), sent: true, takeOver: false }))
    hasBar(s, askBar('Sam', ''))
    assert.notInclude(
      s.pending.map(each => each.command.name),
      'presence-watching/PublishPresent',
    )
    s.subscription('present-bar-presses', press('cancel'))
    s.expectHas(PublishPresent.make({ on: false }))
  })

  it('the question settles itself once Sam stops: the server grants this page the thread', () => {
    const s = HtmlScene.start(WatchingNoDeps, {})
    const session = sessionOf(s)
    s.resolve(Watch, seen([{ ...lee, session }, samPresenting]))
    s.resolve(ResolveColors, WatchingMessage.Colored({ colors: {} }))
    s.subscription('presenting', WatchingMessage.PresentingChanged({ on: true }))
    s.resolve(ReadVisibility, WatchingMessage.VisibilityRead({ shareWhere: true }))
    hasBar(s, askBar('Sam', ''))
    s.resolve(
      Announce,
      WatchingMessage.Announced({ answer: answer([{ ...lee, session, presenting: true }, sam], { presenting: true }), sent: true, takeOver: false }),
    )
    hasBar(s, presenterBar(0))
  })

  it('taken over by Sam: this tab’s own lease stops presenting, the server confirms, and the page stops', () => {
    const { s, session, mine } = presenting([sam])
    hasBar(s, presenterBar(0))
    s.subscription('presence-changes', WatchingMessage.Changed({ view: view([{ ...mine, presenting: false }, samPresenting]) }))
    s.expectHas(Announce.make({ session, following: '' }))
    s.resolve(Announce, WatchingMessage.Announced({ answer: answer([{ ...mine, presenting: false }, samPresenting]), sent: true, takeOver: false }))
    s.expectHas(PublishPresent.make({ on: false }))
    s.resolve(PublishPresent, WatchingMessage.PresentingChanged({ on: false }))
    hasBar(s, viewerBar('Sam', ''))
  })
})
