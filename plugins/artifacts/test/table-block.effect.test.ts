// @vitest-environment happy-dom
import * as NodeServices from '@effect/platform-node/NodeServices'
import { BrowserHost } from '@effect/ui/html'
import { HtmlScene } from '@effect/ui/html/testing'
import { Locator } from '@effect/ui/testing'
import { assert, describe, it } from '@effect/vitest'
import { uiContributions } from '@notrecode/runtime-contracts/ui-contribution'
import { uiHostPlugin } from '@notrecode/runtime-contracts/ui-host'
import { Effect } from 'effect'
import { TableBlock } from '../src/ui/table-block.ts'
import { artifactsKernel, scratch } from './harness.ts'

/** A CSV or TSV fence in an answer (`src/ui/table-block.ts`): a table when its text is one, the code it is otherwise. */

/** The block on a page of its own, read at once: its first frame is what it is, never an empty box. */
const mounted = Effect.fn('mount a table block')(function* (text: string, language = 'csv') {
  const element = yield* Effect.acquireRelease(
    Effect.sync(() => document.body.appendChild(document.createElement('div'))),
    created => Effect.sync(() => created.remove()),
  )
  yield* BrowserHost.mountEffect(TableBlock, { language, text }, element, { head: false })

  return {
    element,
    cells: () => [...element.querySelectorAll('td')].map(cell => cell.textContent),
    text: (selector: string) => element.querySelector(selector)?.textContent ?? null,
  }
})

describe('a CSV or TSV code block', () => {
  it.live('draws the csv and tsv slots by default; codeTables: false leaves both as code', () =>
    Effect.gen(function* () {
      const slotsOf = (artifacts: { readonly codeTables?: boolean }) =>
        Effect.gen(function* () {
          const kernel = yield* artifactsKernel({ scratch: yield* scratch, providers: [uiHostPlugin()], artifacts })
          const entries = yield* kernel.invoke(uiContributions, {})

          return entries.flatMap(entry => (entry._tag === 'SlotItem' && entry.slot.startsWith('markdown.code:') ? [[entry.slot, entry.source]] : []))
        })
      const source = { _tag: 'Island' as const, module: '@notrecode/artifacts/ui/table-block' }
      assert.deepStrictEqual(yield* slotsOf({}), [
        ['markdown.code:csv', source],
        ['markdown.code:tsv', source],
      ])
      assert.deepStrictEqual(yield* slotsOf({ codeTables: false }), [])
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  )

  it.effect('scene: opens on the table, and Code shows the text it came from', () =>
    Effect.gen(function* () {
      const s = yield* HtmlScene.make(TableBlock, { text: 'a,b\n1,2', language: 'csv' })
      s.expect(Locator.attr('data-table-block', 'table'))
        .toExist()
        .expect(Locator.tag('code'))
        .toBeAbsent()
        .click(Locator.attr('data-table-block-view', 'code'))
        .expect(Locator.tag('code'))
        .toHaveText('a,b 1,2')
        .click(Locator.attr('data-table-block-view', 'table'))
        .expect(Locator.attr('data-table-block', 'table'))
        .toExist()
    }),
  )

  it.live('draws every cell as text, a French block cut at its semicolons and a tsv one at its tabs only', () =>
    Effect.gen(function* () {
      const french = yield* mounted('Produit;Prix\n"Café, moulu";12,50\n<img src=x>;7,00')
      assert.deepStrictEqual(french.cells(), ['Café, moulu', '12,50', '<img src=x>', '7,00'])
      assert.isNull(french.element.querySelector('img'))
      assert.strictEqual(french.text('[data-table-block-table-count]'), '2 rows · 2 columns')
      assert.deepStrictEqual((yield* mounted('name; first\tsize\nDoe; Jo\t2', 'tsv')).cells(), ['Doe; Jo', '2'])
    }).pipe(Effect.scoped),
  )

  it.live('text that is not a whole table stays exactly the code it is, with no switch', () =>
    Effect.gen(function* () {
      for (const text of ['a,b\n1,2\n3', 'a,b\n1,2,3', 'a,b\n1,"open\n2,3', 'just a sentence', '']) {
        const block = yield* mounted(text)
        assert.strictEqual(block.text('pre code'), text)
        assert.isNull(block.element.querySelector('table, button'), JSON.stringify(text))
      }
      // Tabs a model wrote as spaces: one column, so nothing to line up.
      assert.isNull((yield* mounted('a    b\n1    2', 'tsv')).element.querySelector('table'))
    }).pipe(Effect.scoped),
  )

  it.live('says where the rest of a very wide block is: its code, since there is no file to download', () =>
    Effect.gen(function* () {
      const block = yield* mounted(`${Array.from({ length: 120 }, (_, index) => `c${index + 1}`).join(',')}\n${','.repeat(119)}`)
      assert.match(block.text('[data-table-block-table-notes]') ?? '', /first 100 of 120 columns\. Open Code for the rest\./)
    }).pipe(Effect.scoped),
  )
})
