// @vitest-environment happy-dom
import { HtmlScene } from '@effect/ui/html/testing'
import { Locator } from '@effect/ui/testing'
import { assert, describe, it } from '@effect/vitest'
import { IslandEvents } from '@notrecode/web-plugin'
import { Effect, Option } from 'effect'
import { triggerFireCard, triggersPanel } from '../src/ui-metadata.ts'
import TriggerCardIsland, { cardFromParams, ReadCard, TriggerCardMessage, TriggerCardNoDeps } from '../src/ui/trigger-card.ts'

/**
 * Owner, 2026-12-20: a trigger's wake-up (`trigger:trg_773b8c78`, its prompt, then "Scheduled run date: …") read as plain
 * text in the thread. The `trigger.fire` part draws it as a card, as another agent's mail is drawn: the trigger's name
 * opening it in the Triggers panel, its schedule and the run date, then the prompt.
 */
describe("a trigger's wake-up in a thread", () => {
  const fired = {
    triggerId: 'trg_773b8c78',
    trigger: 'overnight sweep',
    fire: { id: 'fire-1', at: Date.UTC(2026, 11, 20, 11, 59, 42) },
    event: { key: 'k', subject: 's', summary: 'every 30 minutes', data: { due: Date.UTC(2026, 11, 20, 11, 59, 41, 990), firedAt: 1 } },
  }
  const params = {
    threadId: 't1',
    messageId: 'm1',
    at: '1',
    data: JSON.stringify(fired),
    text: 'Overnight sweep:\n\n- **land** ready lines\n\nScheduled run date: 2026-12-20T11:59:41.990Z',
  }

  it('is drawn by the trigger card for the `trigger.fire` part', () => {
    assert.strictEqual(triggerFireCard.slot, 'timeline.part:trigger.fire')
    assert.strictEqual(triggerFireCard.source.module, '@notrecode/triggers/ui/trigger-card')
    assert.strictEqual(TriggerCardIsland.events, IslandEvents)
  })

  it('reads the trigger, its schedule and the prompt without the run-date line the head already shows', () => {
    assert.deepStrictEqual(
      cardFromParams(params),
      Option.some({
        triggerId: 'trg_773b8c78',
        name: 'overnight sweep',
        schedule: 'every 30 minutes',
        due: fired.event.data.due,
        body: 'Overnight sweep:\n\n- **land** ready lines',
      }),
    )
    const unscheduled = { ...fired, event: { key: 'k', subject: 's', summary: 'pr opened' } }
    assert.deepStrictEqual(
      cardFromParams({ ...params, data: JSON.stringify(unscheduled), text: 'Review it' }),
      Option.some({ triggerId: 'trg_773b8c78', name: 'overnight sweep', schedule: 'pr opened', due: null, body: 'Review it' }),
    )
    assert.isTrue(Option.isNone(cardFromParams({ ...params, data: '{}' })))
  })

  it.effect('draws the head and the prompt, and its name opens the trigger in the Triggers panel', () =>
    Effect.gen(function* () {
      const s = yield* HtmlScene.make(TriggerCardNoDeps, {})
      const card = Option.getOrThrow(cardFromParams(params))
      s.resolve(ReadCard, TriggerCardMessage.Loaded({ card }))
      s.expect(Locator.attr('data-part', 'trigger-name')).toHaveText('overnight sweep')
      s.expect(Locator.attr('data-part', 'trigger-schedule')).toHaveText('every 30 minutes · 2026-12-20 11:59')
      s.expect(Locator.attr('data-part', 'trigger-body')).toHaveText(/^Overnight sweep:\s*land ready lines$/u)
      s.expect(Locator.tag('strong')).toHaveText('land')
      s.click(Locator.attr('data-part', 'trigger-name')).emitted(IslandEvents.OpenPanel({ kind: triggersPanel.id, params: { triggerId: 'trg_773b8c78' } }))
    }),
  )

  it.effect('keeps the words when the part cannot be read', () =>
    Effect.gen(function* () {
      const s = yield* HtmlScene.make(TriggerCardNoDeps, {})
      s.resolve(ReadCard, TriggerCardMessage.Unreadable({ text: 'Review it' }))
      s.expect(Locator.attr('data-part', 'trigger-body')).toHaveText('Review it')
    }),
  )
})
