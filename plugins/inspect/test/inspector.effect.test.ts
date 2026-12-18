import { Component } from '@effect/ui'
import { HtmlScene } from '@effect/ui/html/testing'
import { Locator } from '@effect/ui/testing'
import { describe, it } from '@effect/vitest'
import { Effect } from 'effect'
import { InspectMessage, InspectorNoDeps, LoadOwners, PublishMode, ReadMode } from '../src/ui/inspector.ts'
import { PageSlots } from '../src/ui/page-slots.ts'

/**
 * Owner, 2026-12-18: while the host was busy, Escape and the Inspect icon did not leave inspect mode; each waited on a
 * `config.set` round trip and the generation swap after it. The mode is the page's own now: it flips on the page event
 * and on Escape in the same update, and leaving only tells the other islands.
 */
describe('inspect mode', () => {
  it.effect('turns on from the page event and off on Escape at once, with no server call', () =>
    Effect.gen(function* () {
      const s = yield* HtmlScene.make(InspectorNoDeps, {})
      s.resolve(ReadMode, InspectMessage.ModeRead({ outlines: false }))
      s.expect(Locator.attr('data-inspect')).toHaveAttribute('data-inspect', 'off')
      s.fireCustomEvent(PageSlots.modeEvent, { detail: { on: true } })
      s.expect(Locator.attr('data-inspect')).toHaveAttribute('data-inspect', 'on')
      s.resolve(LoadOwners, InspectMessage.OwnersRead({ owners: {} }))
      s.fireDocument('keydown', { key: 'Escape' })
      s.expect(Locator.attr('data-inspect')).toHaveAttribute('data-inspect', 'off')
      s.expectExact(PublishMode.make({ on: false }))
      s.resolve(PublishMode, Component.noop)
    }),
  )

  it.effect('starts in the mode the page is in when its chunk loads after a palette row turned it on', () =>
    Effect.gen(function* () {
      const s = yield* HtmlScene.make(InspectorNoDeps, {})
      s.resolve(ReadMode, InspectMessage.ModeRead({ outlines: true }))
      s.expect(Locator.attr('data-inspect')).toHaveAttribute('data-inspect', 'on')
      s.resolve(LoadOwners, InspectMessage.OwnersRead({ owners: {} }))
    }),
  )

  it.effect('ignores an event whose detail is not a mode', () =>
    Effect.gen(function* () {
      const s = yield* HtmlScene.make(InspectorNoDeps, {})
      s.resolve(ReadMode, InspectMessage.ModeRead({ outlines: false }))
      s.fireCustomEvent(PageSlots.modeEvent, { detail: { on: 'yes' } })
      s.expectIgnored()
      s.expect(Locator.attr('data-inspect')).toHaveAttribute('data-inspect', 'off')
    }),
  )
})
