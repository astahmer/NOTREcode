// @vitest-environment happy-dom
import { HtmlScene } from '@effect/ui/html/testing'
import { Locator } from '@effect/ui/testing'
import { assert, describe, it } from '@effect/vitest'
import { contribute } from '@notrecode/kernel/contribution'
import { makeKernel } from '@notrecode/kernel/kernel'
import { definePlugin } from '@notrecode/kernel/plugin'
import { slotCatalog } from '@notrecode/runtime-contracts/slot-catalog'
import { uiContributions } from '@notrecode/runtime-contracts/ui-contribution'
import { Effect } from 'effect'
import { diagramsBuiltin } from '../src/builtin.ts'
import { MermaidDiagram, MermaidDocument } from '../src/diagram-frame.ts'
import { Configure, MermaidBlockNoDeps, MermaidMessage } from '../src/ui/mermaid.ts'

/**
 * The diagrams plugin (additions A6): Mermaid left the Markdown renderer for a `markdown.code:mermaid` slot item, so
 * a mermaid fence is a diagram while this plugin is on and code when it is off (`apps/web/test/markdown-view.effect.test.ts`).
 * The page proof is `plugins/diagrams/test/markdown-mermaid.system.test.ts`.
 */

/** The layout's place in a real kernel: it registers `ui.contributions`, and every plugin adds its entries to it. */
const uiBase = definePlugin({
  id: 'ui-base',
  version: '1.0.0',
  operations: [uiContributions],
  setup: Effect.succeed([contribute(uiContributions).impl({ name: 'base', strength: 'default', run: () => Effect.succeed([]) })]),
})

describe('diagrams', () => {
  it.effect('is on by default and draws the mermaid code block slot with its island', () =>
    Effect.gen(function* () {
      assert.isTrue(diagramsBuiltin.enabledByDefault)
      const [plugin] = yield* Effect.promise(() => diagramsBuiltin.load())
      assert.isDefined(plugin)
      if (plugin === undefined) return
      const kernel = yield* makeKernel([uiBase, plugin])
      const entries = (yield* kernel.invoke(uiContributions, {})).filter(entry => entry.plugin === 'diagrams')
      assert.deepStrictEqual(
        entries.map(entry => (entry._tag === 'SlotItem' ? [entry.slot, entry.source] : entry._tag)),
        [['markdown.code:mermaid', { _tag: 'Island', module: '@notrecode/diagrams/ui/mermaid' }]],
      )
      assert.isTrue(slotCatalog.some(entry => entry.name === 'markdown.code:<language>'))
    }).pipe(Effect.scoped),
  )

  it.effect('scene: draws the block in a sandboxed frame on its readable source, the diagram replacing it once drawn', () =>
    Effect.gen(function* () {
      const source = 'flowchart LR\n  A --> B'
      const s = yield* HtmlScene.make(MermaidBlockNoDeps, {})
      s.expect(Locator.attr('aria-busy', 'true'))
        .toExist()
        .resolve(Configure, MermaidMessage.Configured({ source }))
        .expectMount(MermaidDiagram({ source }))
        .expect(Locator.attr('data-mermaid', 'ready'))
        .toHaveAttribute('sandbox', '')
        .expect(Locator.attr('data-mermaid', 'ready'))
        .toHaveAttribute('srcdoc', MermaidDocument.code(source))
        .expect(Locator.attr('data-mermaid', 'ready'))
        .toHaveAttribute('aria-label', 'Diagram')
    }),
  )

  it.effect('scene: an empty fence says so instead of drawing a blank frame', () =>
    Effect.gen(function* () {
      const s = yield* HtmlScene.make(MermaidBlockNoDeps, {})
      s.resolve(Configure, MermaidMessage.Configured({ source: '\n' }))
        .expect(Locator.attr('data-mermaid', 'empty'))
        .toHaveText('This diagram is empty.')
        .expect(Locator.tag('iframe'))
        .toBeAbsent()
    }),
  )
})
