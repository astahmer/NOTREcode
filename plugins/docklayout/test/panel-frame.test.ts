// @vitest-environment happy-dom
import { View } from '@effect/ui'
import { Html } from '@effect/ui/html'
import { assert, describe, it } from '@effect/vitest'
import { documentVersion, emptyLayout, Layouts } from '@notrecode/runtime-contracts/layout'
import type { IslandParams } from '@notrecode/web-plugin'
import { appeared } from '@notrecode/web-testing/appeared'
import { Effect } from 'effect'
import { createRegistry } from '../src/ui/body.ts'
import type { LayoutMessage } from '../src/ui/model.ts'
import { instanceBody, mounted } from './ui-host.ts'

// PW1: the shell decides how to draw each column. Even pane-filling kinds must reach its frame.
const kinds = [
  { id: 'journal', title: 'Journal' },
  { id: 'guide', title: 'Guide', pageColumn: 'page' },
  { id: 'inbox', title: 'Inbox', pageColumn: 'lane' },
  { id: 'canvas', title: 'Canvas', pageColumn: false },
] as const

describe('the layout hands hosted plugin bodies to the shell', () => {
  for (const kind of kinds) {
    it.effect(`frames the ${kind.id} body with its own instance and column declaration`, () =>
      Effect.gen(function* () {
        const registry = createRegistry<IslandParams>()
        registry.registerKind({ ...kind, body: () => Promise.resolve(instanceBody) })
        const layout = Layouts.openPanel(emptyLayout, { kind: kind.id })
        const h = View.makeHelper<LayoutMessage, object, Html.Elements>({}, Html)
        const element = yield* mounted(
          { registry, defaultDocument: () => ({ version: documentVersion, layout, states: {} }) },
          undefined,
          {
            panelFrame: (panel, declaration, body) =>
              h.div
                .attr('data-frame', panel.id)
                .attr('data-kind', declaration.id)
                .attr('data-column', String(declaration.pageColumn))
                .children(body),
          },
        )
        const body = yield* appeared(element, '[data-wb-body="p0"] [data-instance="p0"]')
        const frame = body.closest('[data-frame]')
        assert.isNotNull(frame)
        assert.strictEqual(frame.getAttribute('data-frame'), 'p0')
        assert.strictEqual(frame.getAttribute('data-kind'), kind.id)
        assert.strictEqual(frame.getAttribute('data-column'), 'pageColumn' in kind ? String(kind.pageColumn) : 'undefined')
      }).pipe(Effect.scoped),
    )
  }
})
