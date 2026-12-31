import { assert, describe, it } from '@effect/vitest'
import { ContextCards } from '@notrecode/runtime-contracts/context-cards'
import { UiContribution } from '@notrecode/runtime-contracts/ui-contribution'
import { Schema } from 'effect'
import {
  cancelTriggerCommand,
  remindCommand,
  runTriggerCommand,
  threadAutomationsCard,
  threadAutomationsEntries,
  threadRemindersItem,
} from '../src/ui-metadata.ts'

/**
 * The thread's automations as a right context card: each armed trigger says what it will do (its prompt or title) and
 * when it next fires, and carries the same Run now and Cancel actions as the dock row through page commands.
 */

const reminder = (input: { readonly id: string; readonly title: string; readonly summary: string; readonly nextText?: string | null }) => ({
  id: input.id,
  title: input.title,
  summary: input.summary,
  nextText: input.nextText ?? null,
})

describe('the Automations card', () => {
  it('decodes as UI contributions, and its row actions name page commands that run triggers.runNow and triggers.disable', () => {
    for (const entry of [threadAutomationsCard, runTriggerCommand, cancelTriggerCommand, remindCommand]) {
      assert.isTrue(Schema.is(UiContribution)(entry), entry._tag)
    }
    const commands = new Set([runTriggerCommand.id, cancelTriggerCommand.id])
    for (const action of threadAutomationsCard.rows.actions) assert.isTrue(commands.has(action.command), action.command)
    assert.deepStrictEqual(
      [runTriggerCommand.run, cancelTriggerCommand.run],
      [
        { _tag: 'Operation', operation: 'triggers.runNow', input: { id: '{input.triggerId}', summary: 'run now from the thread' } },
        { _tag: 'Operation', operation: 'triggers.disable', input: { id: '{input.triggerId}' } },
      ],
    )
  })

  it('shows what each automation will do and when it next fires, with Run now and Cancel on its row', () => {
    const view = ContextCards.view({
      card: threadAutomationsCard,
      answer: [
        reminder({ id: 'w1', title: 'Check the deploy', summary: 'after 30 minutes', nextText: 'in 30m' }),
        reminder({ id: 'w2', title: 'Weekday triage', summary: 'cron 0 9 * * 1-5', nextText: 'in 2h' }),
      ],
      threadId: 't1',
      now: 0,
    })
    assert.strictEqual(view?.id, 'triggers.automations')
    assert.strictEqual(view?.title, 'Triggers')
    assert.strictEqual(view?.summary, '2')
    assert.deepStrictEqual(
      view?.rows.map(row => [row.label, row.detail, row.actions?.map(action => [action.id, action.title, action.icon, action.command, action.input])]),
      [
        [
          'Check the deploy',
          'in 30m',
          [
            ['run', 'Run now', 'play', 'page.triggers.run', { triggerId: 'w1' }],
            ['cancel', 'Disable', 'close', 'page.triggers.cancel', { triggerId: 'w1' }],
          ],
        ],
        [
          'Weekday triage',
          'in 2h',
          [
            ['run', 'Run now', 'play', 'page.triggers.run', { triggerId: 'w2' }],
            ['cancel', 'Disable', 'close', 'page.triggers.cancel', { triggerId: 'w2' }],
          ],
        ],
      ],
    )
    // A source with no clock falls back to its own summary, and an empty thread shows no card.
    const offline = ContextCards.view({
      card: threadAutomationsCard,
      answer: [reminder({ id: 'w3', title: 'PR review', summary: 'PR astahmer/notrecode#12' })],
      threadId: 't1',
      now: 0,
    })
    assert.deepStrictEqual(
      offline?.rows.map(row => [row.label, row.detail]),
      [['PR review', 'PR astahmer/notrecode#12']],
    )
    assert.isNull(ContextCards.view({ card: threadAutomationsCard, answer: [], threadId: 't1', now: 0 }))
  })

  // Owner 2026-12-17 (g): "we need both" — the folded line and the card, each switchable by `threadAutomations`.
  it('places the automations as the folded line, the card, both or neither', () => {
    const ids = (placement: 'none' | 'banner' | 'card' | 'both') => threadAutomationsEntries(placement).map(entry => entry._tag)
    assert.deepStrictEqual(
      [ids('both'), ids('banner'), ids('card'), ids('none')],
      [['SlotItem', 'ThreadBand', 'ContextCard', 'SlotItem'], ['SlotItem', 'ThreadBand'], ['ContextCard', 'SlotItem'], []],
    )
    assert.strictEqual(threadAutomationsEntries('banner')[0], threadRemindersItem)
  })

  // Council 2026-12-17: on a phone the strip's "Automations · 1" sat right under the folded line that already says it.
  it('keeps the card out of the one-line strip when the folded line shows too, and in it when the card is the only place', () => {
    const strip = (placement: 'card' | 'both') =>
      threadAutomationsEntries(placement)
        .filter(entry => entry._tag === 'ContextCard')
        .map(card => ContextCards.view({ card, answer: [reminder({ id: 'w1', title: 'Review', summary: 'after 30 minutes' })], threadId: 't1', now: 0 })?.strip)
    assert.deepStrictEqual([strip('both'), strip('card')], [['never'], ['always']])
  })
})
