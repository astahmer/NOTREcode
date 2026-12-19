// @vitest-environment happy-dom
import { assert, describe, it } from '@effect/vitest'
import { Effect } from 'effect'
import { contextCardsRegion } from '../src/web/views/context-arrangement.ts'
import { bootShell, commandMessages, until } from './fixtures/shell-root.ts'

/**
 * The context column's arrangement is the person's (owner task C2): `page.context.arrange` keeps the cards' order and the
 * ones taken off in `web.regions['context.cards']`, the setting every page and device follows, and an empty one forgets it.
 */

describe("the context cards' arrangement on the page", () => {
  it.effect('keeps the order and the hidden cards in web.regions, and forgets them on Reset', () =>
    Effect.gen(function* () {
      const page = yield* bootShell()
      const arranged = { order: ['host-open.where', 'workspace.changes'], hidden: ['branch-map.branch-map'] }
      for (const message of commandMessages('context.arrange', page.model(), arranged)) page.root.send(message)
      yield* until(page.element, () => page.model().regionLayout[contextCardsRegion] !== undefined)
      assert.deepStrictEqual(page.model().regionLayout[contextCardsRegion], arranged)
      for (const message of commandMessages('context.arrange', page.model(), { order: [], hidden: [] })) page.root.send(message)
      yield* until(page.element, () => page.model().regionLayout[contextCardsRegion] === undefined)
    }).pipe(Effect.scoped),
  )
})
