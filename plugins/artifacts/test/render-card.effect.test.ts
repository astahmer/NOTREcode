// @vitest-environment happy-dom
import { HtmlScene } from '@effect/ui/html/testing'
import { Locator } from '@effect/ui/testing'
import { assert, describe, it } from '@effect/vitest'
import { IslandEvents } from '@notrecode/web-plugin'
import { pageSlots, slotSource } from '@notrecode/web-plugin/page-sources'
import { FitFrame } from '@notrecode/web-plugin/sandboxed-page'
import { Effect } from 'effect'
import { renderCardSlot } from '../src/ui-metadata.ts'
import renderCardIsland, { ArtifactRenderCard, LoadCard, RenderCardEvents, RenderCardMessage, RenderCardNoDeps } from '../src/ui/render-card.ts'

/**
 * The page and diagram card under an `artifacts.put` tool row: a stored page in a sandboxed, no-network frame, a diagram
 * through the diagrams plugin's `markdown.code:mermaid` item (its source while no plugin draws it), nothing for any other
 * artifact. Two cards are two tool calls: opening one full screen leaves the other inline (writing plugins, rule 7).
 */

/** The inline page frame fits its page, up to 360 px. */
const inlineFrame = FitFrame({ label: 'plan.html', min: 48, max: 360 })

const page = (source: string) => RenderCardMessage.Loaded({ card: { kind: 'html', title: 'plan.html', source, truncated: false } })
const diagram = RenderCardMessage.Loaded({ card: { kind: 'mermaid', title: 'Diagram', source: 'graph TD; A-->B', truncated: false } })

describe('the page and diagram card on Effect UI', () => {
  it.effect('is a slot item under each artifacts.put tool row whose code is its own island', () =>
    Effect.sync(() => {
      assert.deepStrictEqual(renderCardSlot, {
        _tag: 'SlotItem',
        plugin: 'artifacts',
        slot: 'timeline.card:artifacts.put',
        id: 'artifacts.render-card',
        title: 'Page or diagram',
        source: { _tag: 'Island', module: '@notrecode/artifacts/ui/render-card' },
      })
      assert.strictEqual(renderCardIsland.component, ArtifactRenderCard)
      assert.strictEqual(renderCardIsland.events, RenderCardEvents)
      assert.strictEqual(RenderCardEvents, IslandEvents)
    }),
  )

  it.effect('a page draws in a sandboxed frame that allows no network, themed with the page tokens', () =>
    Effect.gen(function* () {
      const s = yield* HtmlScene.make(RenderCardNoDeps, {})
      s.expect(Locator.attr('data-artifact-card', 'loading'))
        .toExist()
        .resolve(LoadCard, page('<h1>Release notes</h1><script>fetch("https://example.com")</script>'))
        .expectMount(inlineFrame)
        .expect(Locator.attr('data-artifact-card', 'html'))
        .toExist()
        .expect(Locator.text('plan.html'))
        .toExist()
        .expect(Locator.attr('sandbox'))
        .toHaveAttribute('sandbox', 'allow-scripts')
        .expect(Locator.attr('srcdoc'))
        .toHaveAttribute('srcdoc', /default-src 'none'/)
        .expect(Locator.attr('srcdoc'))
        .toHaveAttribute('srcdoc', /--notre-color-bg:/)
        .expect(Locator.attr('srcdoc'))
        .toHaveAttribute('srcdoc', /:where\(body\)/)
        // The stored page never enters the card's own document.
        .expect(Locator.text('Release notes'))
        .toBeAbsent()
    }),
  )

  it.effect('a diagram shows its source while no plugin draws markdown.code:mermaid, and no frame fetches a script', () =>
    Effect.gen(function* () {
      const s = yield* HtmlScene.make(RenderCardNoDeps, {})
      s.resolve(LoadCard, diagram)
        .expect(Locator.attr('data-artifact-card', 'mermaid'))
        .toExist()
        .expect(Locator.attr('data-artifact-diagram-source'))
        .toHaveText('graph TD; A-->B')
        .expect(Locator.attr('srcdoc'))
        .toBeAbsent()
    }),
  )

  it.effect('a diagram draws through the diagrams item when one is registered', () =>
    Effect.gen(function* () {
      const before = slotSource()
      pageSlots.provide({
        ordered: slot => (slot === 'markdown.code:mermaid' ? [{ id: 'diagrams.mermaid' }] : []),
        load: () => new Promise(() => {}),
        version: () => 1,
        subscribe: () => () => undefined,
      })
      yield* Effect.addFinalizer(() => Effect.sync(() => pageSlots.provide(before)))
      const s = yield* HtmlScene.make(RenderCardNoDeps, {})
      s.resolve(LoadCard, diagram)
        .expect(Locator.attr('data-slot-item', 'diagrams.mermaid'))
        .toExist()
        .expect(Locator.attr('data-artifact-diagram-source'))
        .toBeAbsent()
    }).pipe(Effect.scoped),
  )

  it.effect('another artifact draws nothing, and a refused read says how to retry', () =>
    Effect.gen(function* () {
      const none = yield* HtmlScene.make(RenderCardNoDeps, {})
      none
        .resolve(LoadCard, RenderCardMessage.Loaded({ card: null }))
        .expect(Locator.attr('data-artifact-card', 'none'))
        .toExist()
      const failed = yield* HtmlScene.make(RenderCardNoDeps, {})
      failed
        .resolve(LoadCard, RenderCardMessage.Failed({ message: 'ArtifactNotFound: no artifact a-1. Reload the thread to retry.' }))
        .expect(Locator.attr('data-artifact-card', 'failed'))
        .toHaveText(/Reload the thread to retry/)
    }),
  )

  it.effect('two cards keep their own state: one opened full screen leaves the other inline', () =>
    Effect.gen(function* () {
      const one = yield* HtmlScene.make(RenderCardNoDeps, {})
      const two = yield* HtmlScene.make(RenderCardNoDeps, {})
      one.resolve(LoadCard, page('<h1>One</h1>')).expectMount(inlineFrame)
      two.resolve(LoadCard, page('<h1>Two</h1>')).expectMount(inlineFrame)
      one
        .click(Locator.attr('data-artifact-open-fullscreen'))
        .expect(Locator.attr('data-artifact-fullscreen'))
        .toExist()
        .expect(Locator.attr('aria-modal'))
        .toHaveAttribute('aria-modal', 'true')
      two
        .expect(Locator.attr('data-artifact-fullscreen'))
        .toBeAbsent()
        .expect(Locator.attr('srcdoc'))
        .toHaveAttribute('srcdoc', /<h1>Two<\/h1>/)
      one
        .click(Locator.attr('data-artifact-close-fullscreen'))
        .expectMount(inlineFrame)
        .expect(Locator.attr('data-artifact-fullscreen'))
        .toBeAbsent()
        .expect(Locator.attr('srcdoc'))
        .toHaveAttribute('srcdoc', /<h1>One<\/h1>/)
    }),
  )
})
