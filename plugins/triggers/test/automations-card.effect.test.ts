// @vitest-environment happy-dom
import { HtmlScene } from '@effect/ui/html/testing'
import { Locator } from '@effect/ui/testing'
import { PreviewCard, PreviewCardEvents } from '@effect/ui-kit'
import { assert, describe, it } from '@effect/vitest'
import { IslandEvents } from '@notrecode/web-plugin'
import { cardTabsChild } from '@notrecode/web-plugin/card-tabs'
import { Subscription } from '@effect/ui'
import { TextKit } from '@notrecode/runtime-contracts/text'
import { truncate } from '@notrecode/web-plugin/design'
import { Effect } from 'effect'
import type { Fire, ListedTrigger } from '../src/contracts.ts'
import { threadAutomationsCardBody } from '../src/ui-metadata.ts'
import { AutomationLines } from '../src/ui/automation-lines.ts'
import automationsIsland, {
  ActOnAutomation,
  AutomationsCard,
  AutomationsCardMessage,
  AutomationsCardNoDeps,
  LoadAutomations,
  StartAutomations,
} from '../src/ui/automations-card.ts'

/**
 * The Automations card's body (owner 2026-12-18): Active by default with Run now and Cancel, All with the disabled ones
 * muted and without buttons, Past runs with the thread's fires; a row opens the Triggers panel; resting on a row opens a
 * hover card with when it fires next, what it watches, its fires and who made it.
 */

const now = Date.UTC(2026, 11, 18, 12)
const minute = 60_000

const trigger = (input: Partial<ListedTrigger> & { readonly id: string; readonly title: string }): ListedTrigger => ({
  name: input.title,
  source: { type: 'timer', config: { every: '30m' } },
  where: [],
  action: { _tag: 'Wake', threadId: 't1', message: input.title },
  dedupKey: null,
  rateLimit: { max: 30, perSeconds: 3600 },
  onMissed: 'latest',
  once: false,
  enabled: true,
  origin: 'api',
  file: null,
  createdBy: 'agent:lead',
  createdAt: now - 2 * 60 * minute,
  updatedAt: now - 2 * 60 * minute,
  summary: 'every 30 minutes',
  fires: 0,
  lastFiredAt: null,
  nextAt: now + 30 * minute,
  nextText: 'in 30m',
  problem: null,
  ...input,
})

const fire = (input: {
  readonly id: string
  readonly triggerId: string
  readonly at: number
  readonly outcome: Fire['outcome']
  readonly reason?: string
}): Fire => ({
  triggerName: input.triggerId,
  dedupKey: null,
  event: { key: null, subject: null, summary: 'tick', data: null },
  result: null,
  depth: 0,
  reason: input.reason ?? 'source timer: 30 minutes elapsed',
  ...input,
})

const ci = trigger({ id: 'ci', title: 'CI watch', fires: 2, lastFiredAt: now - 10 * minute })
const digest = trigger({
  id: 'digest',
  title: 'Morning digest',
  summary: 'cron 0 9 * * 1-5',
  nextAt: now + 30 * 60 * minute,
  nextText: 'in 1d',
  origin: 'file',
  file: '.notrecode/triggers/digest.json',
})
const old = trigger({ id: 'old', title: 'Old PR watch', enabled: false, nextAt: null, nextText: null })
const fires = [
  fire({ id: 'f3', triggerId: 'ci', at: now - 10 * minute, outcome: 'failed', reason: 'thread busy' }),
  fire({ id: 'f2', triggerId: 'digest', at: now - 60 * minute, outcome: 'fired' }),
  fire({ id: 'f1', triggerId: 'ci', at: now - 40 * minute, outcome: 'fired' }),
]

const loaded = (threadId: string) =>
  Effect.gen(function* () {
    const s = yield* HtmlScene.make(AutomationsCardNoDeps, {})
    s.expectHas(StartAutomations.make()).resolve(StartAutomations, AutomationsCardMessage.Started({ threadId }))
    s.expectHas(LoadAutomations.make({ threadId })).resolve(LoadAutomations, AutomationsCardMessage.Loaded({ triggers: [digest, old, ci], fires, now }))

    return s
  })

const rows = (root: Parameters<typeof Locator.all>[0], attr: string) => Locator.all(root, Locator.attr(attr)).map(node => node.attrs?.[attr])

describe('the Automations card body', () => {
  it.effect('replaces the card generic rows, and the module is the provided component', () =>
    Effect.sync(() => {
      assert.strictEqual(threadAutomationsCardBody.slot, 'context.card:triggers.automations')
      assert.deepStrictEqual(threadAutomationsCardBody.source, { _tag: 'Island', module: '@notrecode/triggers/ui/automations-card' })
      assert.strictEqual(automationsIsland.component, AutomationsCard)
    }),
  )

  it.effect('opens on Active, soonest first with Run now and Cancel; All adds the disabled one without buttons', () =>
    Effect.gen(function* () {
      const s = yield* loaded('active')
      s.expect(Locator.attr('data-card-tab', 'active')).toHaveText('Active2')
      s.expect(Locator.attr('data-card-tab', 'all')).toHaveText('All3')
      s.expect(Locator.attr('data-card-tab', 'past')).toHaveText('Past runs✗1')
      s.expect(Locator.attr('data-card-tab', 'active')).toHaveAttribute('aria-selected', 'true')
      assert.deepStrictEqual(rows(s.root, 'data-automation'), ['ci', 'digest'])
      s.expect(Locator.attr('data-automation', 'ci')).toHaveText('CI watchin 30mRun nowCancel')
      s.click(Locator.attr('aria-label', 'Run now: CI watch'))
      s.expectHas(ActOnAutomation.make({ threadId: 'active', id: 'ci', act: 'run' })).resolve(
        ActOnAutomation,
        AutomationsCardMessage.Loaded({ triggers: [digest, old, ci], fires, now }),
      )
      s.click(Locator.attr('aria-label', 'Cancel: Morning digest'))
      s.expectHas(ActOnAutomation.make({ threadId: 'active', id: 'digest', act: 'cancel' })).resolve(
        ActOnAutomation,
        AutomationsCardMessage.Loaded({ triggers: [digest, old, ci], fires, now }),
      )

      s.childEmit(cardTabsChild.component, 'automations-tabs', cardTabsChild.selected('all'))
      assert.deepStrictEqual(rows(s.root, 'data-automation'), ['ci', 'digest', 'old'])
      s.expect(Locator.attr('data-automation', 'old')).toHaveAttribute('data-enabled', 'false')
      s.expect(Locator.attr('data-automation', 'old')).toHaveText('Old PR watchDisabled')
    }),
  )

  it.effect('Past runs lists the thread fires newest first, and a row opens its trigger in the Triggers panel', () =>
    Effect.gen(function* () {
      const s = yield* loaded('past')
      s.childEmit(cardTabsChild.component, 'automations-tabs', cardTabsChild.selected('past'))
      assert.deepStrictEqual(rows(s.root, 'data-fire'), ['f3', 'f2', 'f1'])
      s.expect(Locator.attr('data-fire', 'f3')).toHaveText(/^✗CI watch\d{1,2}:\d\d(?: [AP]M)? · thread busy$/u)
      s.expect(Locator.attr('data-fire', 'f2')).toHaveText(/^✓Morning digest\d{1,2}:\d\d(?: [AP]M)?$/u)
      s.expect(Locator.attr('data-part', 'automations-more')).toBeAbsent()
      s.click(Locator.attr('data-fire', 'f2')).emitted(IslandEvents.OpenPanel({ kind: 'triggers', params: { triggerId: 'digest' } }))
    }),
  )

  it.effect('the picked tab sticks for the thread when the card mounts again', () =>
    Effect.gen(function* () {
      const first = yield* loaded('sticky')
      first.childEmit(cardTabsChild.component, 'automations-tabs', cardTabsChild.selected('past'))
      const again = yield* loaded('sticky')
      again.expect(Locator.attr('data-card-tab', 'past')).toHaveAttribute('aria-selected', 'true')
      const other = yield* loaded('other')
      other.expect(Locator.attr('data-card-tab', 'active')).toHaveAttribute('aria-selected', 'true')
    }),
  )

  it.effect('a card drawn again shows the thread’s last read before it reads again; a new thread waits for its own', () =>
    Effect.gen(function* () {
      yield* loaded('remount')
      const again = yield* HtmlScene.make(AutomationsCardNoDeps, {})
      again.expectHas(StartAutomations.make()).resolve(StartAutomations, AutomationsCardMessage.Started({ threadId: 'remount' }))
      again.expectHas(LoadAutomations.make({ threadId: 'remount' }))
      assert.deepStrictEqual(rows(again.root, 'data-automation'), ['ci', 'digest'])
      again.resolve(LoadAutomations, AutomationsCardMessage.Loaded({ triggers: [digest, old, ci], fires, now }))
      const fresh = yield* HtmlScene.make(AutomationsCardNoDeps, {})
      fresh.expectHas(StartAutomations.make()).resolve(StartAutomations, AutomationsCardMessage.Started({ threadId: 'never-read' }))
      fresh.expectHas(LoadAutomations.make({ threadId: 'never-read' }))
      assert.deepStrictEqual(rows(fresh.root, 'data-automation'), [])
      fresh.resolve(LoadAutomations, AutomationsCardMessage.Loaded({ triggers: [], fires: [], now }))
    }),
  )

  it.effect('resting on a row opens its hover card, and Escape closes it; a device without hover never opens one', () =>
    Effect.gen(function* () {
      const s = yield* loaded('hover')
      s.subscription(Subscription.keyOf('hover-capable'), AutomationsCardMessage.HoverCapable({ yes: true }))
      s.fire(Locator.attr('data-automation', 'ci'), 'mouseenter')
      s.expect(Locator.attr('data-automation-card', 'ci')).toBeAbsent()
      s.subscription(Subscription.keyOf('automation-rest', 'ci'), AutomationsCardMessage.Rested({ id: 'ci' }))
      s.expect(Locator.attr('data-automation-card', 'ci')).toExist()
      s.expect(Locator.attr('data-automation-line', 'next')).toHaveText('Next in 30m')
      s.expect(Locator.attr('data-automation-line', 'source')).toHaveText('every 30 minutes')
      s.expect(Locator.attr('data-automation-line', 'fires')).toHaveText(/^Fired 2× · last \d{1,2}:\d\d(?: [AP]M)?$/u)
      s.expect(Locator.attr('data-automation-line', 'origin')).toHaveText('agent:lead · 2h ago')
      s.childEmit(PreviewCard, 'automation-card', PreviewCardEvents.RequestedClose({ reason: 'escape-key' }))
      s.expect(Locator.attr('data-automation-card', 'ci')).toBeAbsent()

      const phone = yield* loaded('phone')
      phone.subscription(Subscription.keyOf('hover-capable'), AutomationsCardMessage.HoverCapable({ yes: false }))
      phone.fire(Locator.attr('data-automation', 'ci'), 'mouseenter')
      phone.expect(Locator.attr('data-automation-card', 'ci')).toBeAbsent()
    }),
  )
})

describe('the automation hover card lines', () => {
  it('says when it fires next, what it watches, how often it fired, its last three fires and who made it', () => {
    const lines = AutomationLines.of({ trigger: ci, fires, now })
    assert.deepStrictEqual(
      lines.map(line => [line.part, line.tone]),
      [
        ['next', ''],
        ['source', ''],
        ['fires', ''],
        ['fire', 'failed'],
        ['fire', 'done'],
        ['origin', ''],
      ],
    )
    assert.match(lines[3]?.value ?? '', /^\d{1,2}:\d\d(?: [AP]M)? · thread busy$/u)
  })

  it.effect('says when a row fires next or last fired in the shared time words, the full date in its tip, never a raw instant', () =>
    Effect.gen(function* () {
      const soon = trigger({ id: 'soon', title: 'Check the deploy', nextAt: now + 42 * minute, nextText: 'in 3h' })
      const far = trigger({ id: 'far', title: 'Quarterly review', nextAt: now + 30 * 24 * 60 * minute, nextText: null })
      const fired = trigger({
        id: 'fired',
        title: 'Midnight check',
        source: { type: 'timer', config: { at: '2026-12-18T11:00:00.000Z' } },
        summary: 'at 2026-12-18T11:00:00.000Z',
        once: true,
        fires: 1,
        lastFiredAt: now - 60 * minute,
        nextAt: null,
        nextText: null,
      })
      const s = yield* HtmlScene.make(AutomationsCardNoDeps, {})
      s.expectHas(StartAutomations.make()).resolve(StartAutomations, AutomationsCardMessage.Started({ threadId: 'when' }))
      s.expectHas(LoadAutomations.make({ threadId: 'when' })).resolve(
        LoadAutomations,
        AutomationsCardMessage.Loaded({ triggers: [soon, far, fired], fires: [], now }),
      )
      s.expect(Locator.attr('data-automation-when', 'soon')).toHaveText('in 42m')
      s.expect(Locator.attr('data-automation-when', 'far')).toHaveText('Jan 17, 2027')
      s.expect(Locator.attr('data-automation-when', 'fired')).toHaveText('fired 1h ago')
      s.expect(Locator.attr('data-automation-when', 'fired')).toHaveAttribute('data-tip', TextKit.fullDate({ at: now - 60 * minute }))
      s.expect(Locator.attr('data-automation-when', 'far')).toHaveAttribute('data-tip', TextKit.fullDate({ at: now + 30 * 24 * 60 * minute }))
    }),
  )

  it.effect('a watcher row shortens its long watch line, so the line never runs under Run now', () =>
    Effect.gen(function* () {
      const watcher = trigger({
        id: 'verdict',
        title: 'Landing verdict',
        summary: 'landing verdict for l-2460-fix-asks-audit-ui-0785',
        nextAt: null,
        nextText: null,
      })
      const s = yield* HtmlScene.make(AutomationsCardNoDeps, {})
      s.expectHas(StartAutomations.make()).resolve(StartAutomations, AutomationsCardMessage.Started({ threadId: 'long' }))
      s.expectHas(LoadAutomations.make({ threadId: 'long' })).resolve(LoadAutomations, AutomationsCardMessage.Loaded({ triggers: [watcher], fires: [], now }))
      s.expect(Locator.attr('data-automation-when', 'verdict')).toHaveAttribute('class', new RegExp(truncate, 'u'))
    }),
  )

  it('names a far fire by its date, a file trigger by its file, a disabled one as Disabled, and a watcher by what it waits for', () => {
    assert.match(AutomationLines.of({ trigger: digest, fires: [], now })[0]?.value ?? '', /^Next in 1d · /u)
    const stuck = AutomationLines.of({ trigger: { ...ci, nextAt: null, nextText: null, problem: 'where.summary: why. What to write.' }, fires: [], now })
    assert.deepInclude(stuck[0], { value: 'Cannot fire: where.summary: why. What to write.', tone: 'failed' })
    assert.deepStrictEqual(AutomationLines.of({ trigger: digest, fires: [], now }).at(-1), {
      part: 'origin',
      glyph: 'file',
      value: '.notrecode/triggers/digest.json',
      tone: '',
    })
    assert.strictEqual(AutomationLines.of({ trigger: old, fires: [], now })[0]?.value, 'Disabled')
    const watcher = trigger({ id: 'pr', title: 'PR review', summary: 'PR astahmer/notrecode#12', nextAt: null, nextText: null })
    assert.deepStrictEqual(
      AutomationLines.of({ trigger: watcher, fires: [], now }).map(line => line.value),
      ['Waits for PR astahmer/notrecode#12', 'agent:lead · 2h ago'],
    )
  })
})
