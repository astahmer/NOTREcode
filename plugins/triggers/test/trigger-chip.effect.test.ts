// @vitest-environment happy-dom
import { HtmlScene } from '@effect/ui/html/testing'
import { PreviewCard, PreviewCardEvents } from '@effect/ui-kit'
import { Locator, Story } from '@effect/ui/testing'
import { assert, describe, it } from '@effect/vitest'
import { slotWhenHolds } from '@notrecode/runtime-contracts/slot-when'
import { IslandEvents } from '@notrecode/web-plugin'
import { Effect } from 'effect'
import { triggerCodeChip, triggerIdChip, triggersPanel } from '../src/ui-metadata.ts'
import TriggerChipIsland, { Message, ReadParams, Resolve, TriggerChipNoDeps } from '../src/ui/trigger-chip.ts'
import { LoadHistory, LoadThreadTitles, LoadTrigger, LoadTriggers, TriggersMessage, TriggersNoDeps, triggersUrl } from '../src/ui/triggers.ts'

/**
 * Owner, 2026-12-18: a trigger id a message names (`trg_ae18f58e`) was raw text. The timeline offers a bare prefixed id
 * to `markdown.inline:id` and inline code to `markdown.inline:code`; the trigger chip there reads `triggers.get`, names
 * the trigger and opens it in the Triggers panel, or stays what it was when no trigger answers. Owner, 2026-12-19: the
 * chip reads the trigger's name, not `trg_…`, as thread and run chips read theirs; the id stays in the hover card.
 */
describe('a trigger id in a message', () => {
  it('is offered to the chip only when it is a trigger id, bare or as code', () => {
    assert.strictEqual(triggerIdChip.slot, 'markdown.inline:id')
    assert.strictEqual(triggerCodeChip.slot, 'markdown.inline:code')
    assert.strictEqual(triggerIdChip.source.module, '@notrecode/triggers/ui/trigger-chip')
    assert.strictEqual(TriggerChipIsland.events, IslandEvents)
    assert.deepStrictEqual(triggersPanel.params, ['triggerId'])
    const draws = (value: string) => slotWhenHolds({ when: triggerIdChip.when, params: { value } })
    assert.isTrue(draws('trg_ae18f58e'))
    for (const value of ['trg_ae18f58', 'trg_ae18f58e0', 'run_ae18f58e', 'ae18f58e', 'trg_AE18F58E']) assert.isFalse(draws(value), value)
  })

  it.effect('shows the trigger name, keeps the id in its hover card and opens it in the Triggers panel', () =>
    Effect.gen(function* () {
      const s = yield* HtmlScene.make(TriggerChipNoDeps, {})
      s.resolve(ReadParams, Message.Params({ triggerId: 'trg_ae18f58e', code: false }))
      s.expectExact(Resolve.make({ triggerId: 'trg_ae18f58e' }))
      s.expect(Locator.tag('span')).toHaveText('trg_ae18f58e')
      const nightly = { name: 'nightly-review', enabled: true, summary: 'cron 0 3 * * *', fires: 4, lastFiredAt: Date.UTC(2026, 11, 18, 3, 0) }
      s.resolve(Resolve, Message.Resolved({ found: nightly }))
      s.expect(Locator.attr('data-trigger-chip', 'trg_ae18f58e')).toHaveText('⏱nightly-review')
      s.expect(Locator.attr('data-trigger-chip', 'trg_ae18f58e')).toHaveAttribute('data-ref-state', 'on')
      s.childEmit(PreviewCard, 'trigger-card', PreviewCardEvents.RequestedOpen({ triggerId: null, reason: 'trigger-hover' }))
      s.expectExact(Resolve.make({ triggerId: 'trg_ae18f58e' }))
      s.resolve(Resolve, Message.Resolved({ found: nightly }))
      s.expect(Locator.attr('data-trigger-chip-card', 'trg_ae18f58e')).toHaveText(/^nightly-reviewtrg_ae18f58eStateon/u)
      s.expect(Locator.attr('data-ref-fact', 'Last')).toHaveText('Last2026-12-18 03:00')
      s.click(Locator.attr('data-trigger-chip', 'trg_ae18f58e')).emitted(IslandEvents.OpenPanel({ kind: 'triggers', params: { triggerId: 'trg_ae18f58e' } }))
    }),
  )

  it.effect('stays code when no trigger answers', () =>
    Effect.gen(function* () {
      const s = yield* HtmlScene.make(TriggerChipNoDeps, {})
      s.resolve(ReadParams, Message.Params({ triggerId: 'trg_00000000', code: true }))
      s.resolve(Resolve, Message.Missing())
      s.expect(Locator.tag('code')).toHaveText('trg_00000000')
    }),
  )

  it.effect('the Triggers panel opened on a trigger opens its history', () =>
    Effect.gen(function* () {
      const nightly = {
        id: 'trg_ae18f58e',
        name: 'nightly-review',
        source: { type: 'cron', config: { expression: '0 3 * * *' } },
        where: [],
        action: { _tag: 'Wake' as const, threadId: 't-here' },
        dedupKey: null,
        rateLimit: { max: 1, perSeconds: 60 },
        onMissed: 'latest' as const,
        once: false,
        enabled: true,
        origin: 'api' as const,
        file: null,
        createdBy: 'web-dev',
        createdAt: 1,
        updatedAt: 1,
        summary: 'cron 0 3 * * *',
        fires: 0,
        lastFiredAt: null,
        title: 'nightly-review',
        nextAt: null,
        nextText: null,
        problem: null,
      }
      const panel = yield* Story.make(TriggersNoDeps, {})
      panel
        .resolve(triggersUrl.reading, triggersUrl.defaults)
        .resolve(LoadTriggers, TriggersMessage.Loaded({ triggers: [nightly], now: 1, focus: 'trg_ae18f58e' }))
        .expectExact(LoadThreadTitles.make({ ids: ['t-here'] }), triggersUrl.save({ trigger: 'trg_ae18f58e' }), LoadHistory.make({ id: 'trg_ae18f58e' }))
        .resolve(LoadThreadTitles, TriggersMessage.ReadThreadTitles({ titles: {} }))
        .resolve(triggersUrl.writing, undefined)
      panel.resolve(LoadHistory, TriggersMessage.LoadedHistory({ id: 'trg_ae18f58e', fires: [] }))
      assert.strictEqual(panel.model.open, 'trg_ae18f58e')
      assert.deepStrictEqual(
        panel.model.triggers.map(trigger => trigger.id),
        ['trg_ae18f58e'],
      )
      // Closed by hand, a later reload of the list (after a switch) leaves it closed.
      panel
        .send(TriggersMessage.ClickedHistory({ id: 'trg_ae18f58e' }))
        .expectExact(triggersUrl.save({ trigger: '' }))
        .resolve(triggersUrl.writing, undefined)
      panel.send(TriggersMessage.Loaded({ triggers: [], now: 1, focus: 'trg_ae18f58e' }))
      assert.strictEqual(panel.model.open, '')
    }),
  )

  // Owner, 2026-12-21: a chip pressed while `triggers.list` failed opened a Triggers panel that showed only the failure.
  it.effect('the Triggers panel opened on a trigger whose list cannot be read still opens that trigger, and says the list failed', () =>
    Effect.gen(function* () {
      const timer = {
        id: 'trg_773b8c78',
        name: 'wake ae2be877 on timer 45m',
        source: { type: 'timer', config: { every: '30m' } },
        where: [],
        action: { _tag: 'Wake' as const, threadId: 't-here' },
        dedupKey: null,
        rateLimit: { max: 1, perSeconds: 60 },
        onMissed: 'latest' as const,
        once: false,
        enabled: true,
        origin: 'api' as const,
        file: null,
        createdBy: 'web-dev',
        createdAt: 1,
        updatedAt: 1,
        summary: 'every 30 minutes',
        fires: 0,
        lastFiredAt: null,
        title: 'wake ae2be877 on timer 45m',
        nextAt: null,
        nextText: null,
        problem: null,
      }
      const listFailure = 'triggers.list: the server failed unexpectedly'
      const panel = yield* Story.make(TriggersNoDeps, {})
      panel
        .resolve(triggersUrl.reading, triggersUrl.defaults)
        .resolve(LoadTriggers, TriggersMessage.Failed({ message: listFailure, focus: 'trg_773b8c78' }))
        .expectExact(LoadTrigger.make({ id: 'trg_773b8c78', failed: listFailure }))
        .resolve(LoadTrigger, TriggersMessage.Loaded({ triggers: [timer], now: 1, focus: 'trg_773b8c78', failed: listFailure }))
        .expectExact(LoadThreadTitles.make({ ids: ['t-here'] }), triggersUrl.save({ trigger: 'trg_773b8c78' }), LoadHistory.make({ id: 'trg_773b8c78' }))
        .resolve(LoadThreadTitles, TriggersMessage.ReadThreadTitles({ titles: {} }))
        .resolve(triggersUrl.writing, undefined)
      panel.resolve(LoadHistory, TriggersMessage.LoadedHistory({ id: 'trg_773b8c78', fires: [] }))
      assert.strictEqual(panel.model.open, 'trg_773b8c78')
      assert.deepStrictEqual(
        panel.model.triggers.map(trigger => trigger.id),
        ['trg_773b8c78'],
      )
      assert.strictEqual(panel.model.listFailure, listFailure)
    }),
  )
})
