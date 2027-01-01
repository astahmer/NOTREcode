// @vitest-environment happy-dom
import { HtmlScene } from '@effect/ui/html/testing'
import { Locator } from '@effect/ui/testing'
import { describe, it } from '@effect/vitest'
import { DiffStatNoDeps, Load, Message } from '@notrecode/reviews/ui/diff-stat'
import { diffColors } from '@notrecode/reviews/diff-colors'
import { IslandEvents } from '@notrecode/web-plugin'
import { Effect } from 'effect'

/**
 * DSH's diff stat in the thread's top bar (owner round 5, r5-img6), reviews' `thread.header.actions` island: "+386 −347"
 * from `reviews.threadDiff`'s totals, a press opening the Review panel on the thread. No workspace or no change draws
 * nothing; a failed read is a retry that says why.
 */

const chip = Locator.attr('id', 'diff-stat')
const added = Locator.attr('data-part', 'diff-added')
const removed = Locator.attr('data-part', 'diff-removed')

/** A YumCSS class list carries one atom per declaration: the atom is a member of it. */
const hasClass = (atoms: string) => new RegExp(`(?:^|\\s)${atoms}(?:\\s|$)`, 'u')

const loaded = (answer: typeof Message.Type) =>
  Effect.gen(function* () {
    const scene = yield* HtmlScene.make(DiffStatNoDeps, {})

    scene.expectHas(Load.make())
    return scene.resolve(Load, answer)
  })

describe('the diff stat in the top bar', () => {
  it.effect('shows the lines added and removed against the base, and opens the review', () =>
    Effect.gen(function* () {
      const scene = yield* loaded(Message.Loaded({ thread: 't1', stat: { files: 4, additions: 386, deletions: 347, base: 'main', truncated: false } }))
      scene.expect(chip).toHaveText('+386 −347')
      scene.expect(chip).toHaveAttribute('aria-label', 'Review changes: 4 files, 386 added and 347 removed lines')
      scene.expect(chip).toHaveAttribute('data-tip', '4 files changed against main · open the review')
      scene.click(chip).emitted(IslandEvents.OpenPanel({ kind: 'review', params: { threadId: 't1' } }))
    }),
  )

  it.effect('colours the added count in the diff\u2019s added tone and the removed one in its removed tone', () =>
    Effect.gen(function* () {
      const scene = yield* loaded(Message.Loaded({ thread: 't1', stat: { files: 4, additions: 386, deletions: 347, base: 'main', truncated: false } }))
      // The tones the Review panel reads the same change set with: green for what was added, red for what was removed.
      scene.expect(added).toHaveText('+386')
      scene.expect(added).toHaveAttribute('class', hasClass(diffColors.added))
      scene.expect(removed).toHaveText('\u2212347')
      scene.expect(removed).toHaveAttribute('class', hasClass(diffColors.removed))
    }),
  )

  it.effect('says the totals are a floor when the patch was cut', () =>
    Effect.gen(function* () {
      const scene = yield* loaded(Message.Loaded({ thread: 't1', stat: { files: 1, additions: 9, deletions: 0, base: 'main', truncated: true } }))
      scene.expect(chip).toHaveAttribute('data-tip', 'at least 1 file changed against main · open the review')
    }),
  )

  it.effect('draws nothing for a thread with no workspace or no change yet', () =>
    Effect.gen(function* () {
      const none = yield* loaded(Message.Loaded({ thread: 't1', stat: null }))
      none.expect(chip).toBeAbsent()
      none.expect(Locator.attr('data-diff-stat', 'none')).toExist()
      const clean = yield* loaded(Message.Loaded({ thread: 't1', stat: { files: 0, additions: 0, deletions: 0, base: 'main', truncated: false } }))
      clean.expect(chip).toBeAbsent()
    }),
  )

  it.effect('a failed read is a retry that says why', () =>
    Effect.gen(function* () {
      const scene = yield* loaded(Message.Failed({ message: 'The changes could not be read (connection lost). Press to retry.' }))
      const retry = Locator.attr('data-diff-stat', 'failed')
      scene.expect(retry).toHaveAttribute('data-tip', 'The changes could not be read (connection lost). Press to retry.')
      scene.click(retry).expectHas(Load.make())
      scene.resolve(Load, Message.Loaded({ thread: 't1', stat: { files: 1, additions: 2, deletions: 1, base: 'main', truncated: false } }))
      scene.expect(retry).toBeAbsent()
      scene.expect(chip).toHaveText('+2 −1')
    }),
  )
})
