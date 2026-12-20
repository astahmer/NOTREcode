import { Html, HtmlServer } from '@effect/ui/html'
import { assert, describe, it } from '@effect/vitest'
import { Effect, Schema } from 'effect'
import { meterBar } from '../src/meter-bar.ts'

type Input = Parameters<typeof meterBar>[1]

const render = (input: Input) =>
  HtmlServer.renderToHtml(
    Html.component({ name: 'MeterBarProbe', model: Schema.Null, message: Schema.Never }).make({
      init: () => null,
      update: $ => $.model,
      view: h => meterBar(h, input),
    }),
    {},
  ).pipe(Effect.map(rendered => rendered.html))

const attribute = (html: string, name: string) => html.match(new RegExp(`${name}="([^"]*)"`))?.[1]

describe('meterBar', () => {
  it.effect('clamps the value to 0..max for both roles and names the range', () =>
    Effect.gen(function* () {
      for (const role of ['meter', 'progressbar'] as const) {
        const over = yield* render({ value: 150, max: 100, role, label: 'Spent' })
        assert.strictEqual(attribute(over, 'role'), role)
        assert.strictEqual(attribute(over, 'aria-valuenow'), '100')
        assert.strictEqual(attribute(over, 'aria-valuemin'), '0')
        assert.strictEqual(attribute(over, 'aria-valuemax'), '100')
        assert.match(over, /width:100%/)
        const under = yield* render({ value: -5, max: 7, role, label: 'Done' })
        assert.strictEqual(attribute(under, 'aria-valuenow'), '0')
        assert.strictEqual(attribute(under, 'aria-valuemax'), '7')
        assert.match(under, /width:0%/)
      }
    }),
  )

  it.effect('reads auto against the thresholds: accent below 0.8, warning from 0.8, danger at 1', () =>
    Effect.gen(function* () {
      const toneAt = (value: number) => render({ value, max: 100, label: 'Spent', tone: 'auto' }).pipe(Effect.map(html => attribute(html, 'data-tone')))
      assert.strictEqual(yield* toneAt(79), 'accent')
      assert.strictEqual(yield* toneAt(80), 'warning')
      assert.strictEqual(yield* toneAt(100), 'danger')
    }),
  )

  it.effect('stays neutral unless a tone is asked for', () =>
    Effect.gen(function* () {
      assert.strictEqual(attribute(yield* render({ value: 100, label: 'Disk used' }), 'data-tone'), 'neutral')
    }),
  )
})
