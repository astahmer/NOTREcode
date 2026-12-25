// @vitest-environment happy-dom
import { HtmlScene } from '@effect/ui/html/testing'
import { PreviewCard, PreviewCardEvents } from '@effect/ui-kit'
import { Locator } from '@effect/ui/testing'
import { assert, describe, it } from '@effect/vitest'
import { slotWhenHolds } from '@notrecode/runtime-contracts/slot-when'
import { IslandEvents } from '@notrecode/web-plugin'
import { Effect } from 'effect'
import { askChip, askCodeChip, askIdChip, workPanel } from '../src/ui-metadata.ts'
import AskChipIsland, { AskChipNoDeps, askLine, Message, ReadParams, Resolve } from '../src/ui/ask-chip.ts'

/**
 * Owner, 2026-12-18: an ask id in a message (`ask:nvcqa71p`, `ask00003`, `^nvcqa71p`) was raw text, and a search for it
 * found nothing. The chip keeps the id as written, its card says what was asked and how far it got, and a click opens
 * Workstreams on it; an id no ask answers stays what it was.
 */
/** The key of the chip's wait for `askId` to be an ask. */
const known = (askId: string) => `known:${JSON.stringify(askId)}`

describe('an ask id in a message', () => {
  it('is offered to the chip as `ask:<id>`, bare, as a plan anchor, or as `ask00003` code', () => {
    assert.deepStrictEqual([askChip.slot, askIdChip.slot, askCodeChip.slot], ['markdown.inline:ask', 'markdown.inline:id', 'markdown.inline:code'])
    assert.strictEqual(askChip.source.module, '@notrecode/workstream/ui/ask-chip')
    assert.strictEqual(AskChipIsland.events, IslandEvents)
    const draws = (item: { readonly when: typeof askChip.when }, value: string) => slotWhenHolds({ when: item.when, params: { value } })
    for (const value of ['nvcqa71p', 'ask00003']) assert.isTrue(draws(askChip, value), value)
    for (const value of ['ask0003', 'nvcqa71pq', 'NVCQA71P', 'nvcqa71i']) assert.isFalse(draws(askChip, value), value)
    assert.isTrue(draws(askCodeChip, 'ask00003'))
    assert.isFalse(draws(askCodeChip, 'nvcqa71p'), 'a random id in code reads as a jj change id')
  })

  it('names the file holding the ask by its name and line, not its folders', () => {
    assert.strictEqual(askLine({ path: '/home/me/.notrecode/data/workstream/asks/notrecode-e7a57474af44.md', line: 6 }), 'notrecode-e7a57474af44.md:6')
    assert.strictEqual(askLine({ path: 'plans/work/asks.md', line: 40 }), 'asks.md:40')
  })

  it.effect('shows the title, keeps the id in a card on what was asked, and opens Workstreams on the ask', () =>
    Effect.gen(function* () {
      const s = yield* HtmlScene.make(AskChipNoDeps, {})
      s.resolve(ReadParams, Message.Params({ askId: 'nvcqa71p', code: false }))
      s.expect(Locator.tag('span')).toHaveText('nvcqa71p')
      s.subscription(known('nvcqa71p'), Message.Known())
      s.expectExact(Resolve.make({ askId: 'nvcqa71p' }))
      s.resolve(
        Resolve,
        Message.Resolved({ found: { title: 'Rich references in chat', state: 'built', landed: 1, commits: 2, threads: 1, where: 'plans/work/asks.md:40' } }),
      )
      const chip = Locator.attr('data-ask-chip', 'nvcqa71p')
      s.expect(chip).toHaveText('◑Rich references in chat')
      s.expect(chip).toHaveAttribute('data-ref-state', 'built')
      s.childEmit(PreviewCard, 'ask-card', PreviewCardEvents.RequestedOpen({ triggerId: null, reason: 'trigger-hover' }))
      s.expectExact(Resolve.make({ askId: 'nvcqa71p' }))
      s.resolve(
        Resolve,
        Message.Resolved({ found: { title: 'Rich references in chat', state: 'built', landed: 1, commits: 2, threads: 1, where: 'plans/work/asks.md:40' } }),
      )
      s.expect(Locator.attr('data-ask-chip-card', 'nvcqa71p')).toHaveText(/^Rich references in chatnvcqa71pStatebuilt/u)
      s.expect(Locator.attr('data-ref-fact', 'Commits')).toHaveText('Commits1 of 2 on trunk')
      s.click(chip).emitted(IslandEvents.OpenPanel({ kind: workPanel.id, params: { item: 'nvcqa71p' } }))
    }),
  )

  it.effect('stays code while it is no ask, and when its read fails', () =>
    Effect.gen(function* () {
      const s = yield* HtmlScene.make(AskChipNoDeps, {})
      s.resolve(ReadParams, Message.Params({ askId: 'ask09999', code: true }))
      s.expect(Locator.tag('code')).toHaveText('ask09999')
      s.subscription(known('ask09999'), Message.Known())
      s.resolve(Resolve, Message.Missing())
      s.expect(Locator.tag('code')).toHaveText('ask09999')
    }),
  )
})
