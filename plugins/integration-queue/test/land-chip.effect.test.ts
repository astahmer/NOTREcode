// @vitest-environment happy-dom
import { HtmlScene } from '@effect/ui/html/testing'
import { PreviewCard, PreviewCardEvents } from '@effect/ui-kit'
import { Locator } from '@effect/ui/testing'
import { assert, describe, it } from '@effect/vitest'
import { slotWhenHolds } from '@notrecode/runtime-contracts/slot-when'
import { IslandEvents } from '@notrecode/web-plugin'
import { Effect } from 'effect'
import { landChip, queuePanel } from '../src/ui-metadata.ts'
import LandChipIsland, { LandChipNoDeps, Message, ReadParams, Resolve } from '../src/ui/land-chip.ts'

const refused = {
  bookmark: 'l-rich-refs',
  status: 'refused',
  at: '2026-12-18 13:40:00',
  by: 'lead',
  sha: null,
  gate: null,
  firstRed: 'plugins/workstream/test/ask-chip.effect.test.ts > keeps the id',
} as const

/**
 * Owner, 2026-12-18: `1702` in a message was a bare number nobody could follow. Written `land:1702` it is a chip that
 * keeps the number, whose card says how that landing attempt ended, and a click opens the Landing queue.
 */
describe('a landing number in a message', () => {
  it('is offered to the chip only as `land:<n>`', () => {
    assert.strictEqual(landChip.slot, 'markdown.inline:land')
    assert.strictEqual(landChip.source.module, '@notrecode/integration-queue/ui/land-chip')
    assert.strictEqual(LandChipIsland.events, IslandEvents)
    const draws = (value: string) => slotWhenHolds({ when: landChip.when, params: { value } })
    for (const value of ['1', '1702', '9999999']) assert.isTrue(draws(value), value)
    for (const value of ['0', '01702', '17020000', '1702a', '']) assert.isFalse(draws(value), value)
  })

  it.effect('keeps the number, opens a card on the verdict, and opens the Landing queue', () =>
    Effect.gen(function* () {
      const s = yield* HtmlScene.make(LandChipNoDeps, {})
      s.resolve(ReadParams, Message.Params({ n: '1702' }))
      s.expectExact(Resolve.make({ n: '1702' }))
      s.expect(Locator.tag('span')).toHaveText('land:1702')
      s.resolve(Resolve, Message.Resolved({ found: refused }))
      const chip = Locator.attr('data-land-chip', '1702')
      s.expect(chip).toHaveText('✕1702')
      s.expect(chip).toHaveAttribute('data-ref-state', 'refused')
      s.childEmit(PreviewCard, 'land-card', PreviewCardEvents.RequestedOpen({ triggerId: null, reason: 'trigger-hover' }))
      s.expectExact(Resolve.make({ n: '1702' }))
      s.resolve(Resolve, Message.Resolved({ found: refused }))
      s.expect(Locator.attr('data-land-chip-card', '1702')).toHaveText(/^l-rich-refsStaterefused/u)
      s.expect(Locator.attr('data-ref-fact', 'First red')).toHaveText(`First red${refused.firstRed}`)
      s.click(chip).emitted(IslandEvents.OpenPanel({ kind: queuePanel.id, params: {} }))
    }),
  )

  it.effect('stays text when the ledger never wrote that number', () =>
    Effect.gen(function* () {
      const s = yield* HtmlScene.make(LandChipNoDeps, {})
      s.resolve(ReadParams, Message.Params({ n: '99' }))
      s.resolve(Resolve, Message.Missing())
      s.expect(Locator.tag('span')).toHaveText('land:99')
    }),
  )
})
