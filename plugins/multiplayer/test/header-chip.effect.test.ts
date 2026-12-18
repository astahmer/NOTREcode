// @vitest-environment happy-dom
import { HtmlScene } from '@effect/ui/html/testing'
import { Locator } from '@effect/ui/testing'
import { assert, describe, it } from '@effect/vitest'
import { IslandEvents } from '@notrecode/web-plugin'
import { Effect } from 'effect'
import type { ThreadSummary } from '../src/contracts.ts'
import ChipIsland, { LoadReach, OpenShare, ReachChipMessage, ReachChipNoDeps } from '../src/ui/header-chip.ts'
import { headerChip } from '../src/ui-metadata.ts'

/** The thread header's reach chip, next to Share: one line saying who can reach the thread; a press opens Share. */

const summary = (over: Partial<ThreadSummary>): ThreadSummary => ({
  thread: 't1',
  line: 'Private',
  detail: '',
  reach: 'private',
  counts: { people: 0, guests: 0, invitations: 0, publicPages: 0 },
  ...over,
})

const chip = Locator.attr('data-multiplayer-reach')

describe('the thread header reach chip', () => {
  it('sits in the thread header before Share', () => {
    assert.deepStrictEqual(
      [headerChip.slot, headerChip.before, headerChip.source.module],
      ['thread.header.actions', ['invites.share'], '@notrecode/multiplayer/ui/header-chip'],
    )
    assert.strictEqual(ChipIsland.events, IslandEvents)
  })

  it.effect('says Private for a thread nobody else reaches, and opens Share when pressed', () =>
    Effect.gen(function* () {
      const s = yield* HtmlScene.make(ReachChipNoDeps, {})
      s.expect(chip).toHaveAttribute('data-multiplayer-reach', 'loading')
      s.resolve(LoadReach, ReachChipMessage.Loaded({ summary: summary({}) }))
      s.expect(chip).toHaveAttribute('data-multiplayer-reach', 'private')
      s.expect(chip).toHaveText('Private')
      s.click(chip)
      s.expectExact(OpenShare.make({ thread: 't1' }))
      s.resolve(OpenShare, ReachChipMessage.Opened({ found: true }))
    }),
  )

  it.effect('names guests and public pages, with the parts in its tip', () =>
    Effect.gen(function* () {
      const s = yield* HtmlScene.make(ReachChipNoDeps, {})
      s.resolve(
        LoadReach,
        ReachChipMessage.Loaded({
          summary: summary({
            line: '2 guests · 1 public page',
            detail: '2 guests, 1 public page',
            reach: 'shared',
            counts: { people: 0, guests: 2, invitations: 0, publicPages: 1 },
          }),
        }),
      )
      s.expect(chip).toHaveText('2 guests · 1 public page')
      s.expect(chip).toHaveAttribute('data-tip', '2 guests, 1 public page. Open Share to change it.')
    }),
  )

  it.effect('marks a thread reachable from the internet', () =>
    Effect.gen(function* () {
      const s = yield* HtmlScene.make(ReachChipNoDeps, {})
      s.resolve(LoadReach, ReachChipMessage.Loaded({ summary: summary({ line: 'Reachable from the internet', reach: 'internet' }) }))
      s.expect(chip).toHaveAttribute('data-multiplayer-reach', 'internet')
      s.expect(chip).toHaveText('Reachable from the internet')
    }),
  )

  it.effect('draws nothing when the thread cannot be summarized (a guest, or multiplayer refused)', () =>
    Effect.gen(function* () {
      const s = yield* HtmlScene.make(ReachChipNoDeps, {})
      s.resolve(LoadReach, ReachChipMessage.Loaded({ summary: null }))
      s.expect(chip).toHaveAttribute('data-multiplayer-reach', 'none')
      s.expect(chip).toHaveAttribute('hidden', '')
    }),
  )
})
