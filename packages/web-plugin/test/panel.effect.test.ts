import { UiSchema } from '@effect/ui'
import { Html } from '@effect/ui/html'
import { HtmlScene } from '@effect/ui/html/testing'
import { Locator } from '@effect/ui/testing'
import { describe, it } from '@effect/vitest'
import { Effect, Schema } from 'effect'
import { panelClasses, PanelParts } from '../src/panel.ts'

const Message = UiSchema.TaggedEnum({ Picked: { value: Schema.String }, Started: {} })

const Model = Schema.Struct({ level: Schema.String, items: Schema.Array(Schema.String), read: Schema.Literals(['reading', 'read', 'failed']) })

/** A panel drawn only from the shared parts: what every panel's page is made of. */
const Sample = Html.component({ name: 'PanelSample', model: Model, message: Message }).make({
  init: $ => $.set({ level: '', items: [], read: 'reading' }),
  update: {
    Picked: ($, { value }) => $.evolve({ level: value }),
    Started: $ => $.evolve({ items: ['first'], read: 'read' }),
  },
  view: (h, model) =>
    h.section
      .attr('data-panel-page', '')
      .class(panelClasses.page)
      .children(
        PanelParts.header(h, {
          title: 'Sample',
          count: model.read === 'read' ? model.items.length : undefined,
          subtitle: 'Every sample of this installation.',
          actions: [h.button.attr('data-sample-new', '').on('click', Message.Started()).children('New sample')],
        }),
        PanelParts.segmented(h, {
          label: 'Level',
          value: model.level,
          options: [
            { value: '', label: 'All' },
            { value: 'warn', label: 'Warn' },
            { value: 'error', label: 'Error', icon: 'sample-icon', tip: 'Only the errors', labelHidden: 'always' },
            { value: 'debug', label: 'Debug', icon: 'sample-icon', labelHidden: 'narrow' },
          ],
          onPick: value => Message.Picked({ value }),
          marker: 'data-sample-level',
        }),
        model.read === 'reading'
          ? PanelParts.loading(h, { label: 'Reading samples' })
          : model.items.length === 0
            ? PanelParts.empty(h, { title: 'No sample yet', action: { label: 'New sample', onPress: Message.Started() } })
            : h.ul.class(panelClasses.list).children(model.items.map(item => h.li.key(item).class(panelClasses.row).children(item))),
      ),
})

describe('the shared panel parts', () => {
  it.effect('a header names the panel once, its count appears only once the list is read, and its action sends its message', () =>
    Effect.gen(function* () {
      const s = yield* HtmlScene.make(Sample, {})
      s.expect(Locator.attr('data-panel-title')).toHaveText('Sample')
      s.expect(Locator.attr('data-panel-count')).toBeAbsent()
      s.expect(Locator.attr('data-panel-loading')).toExist()
      s.click(Locator.attr('data-sample-new'))
      s.expect(Locator.attr('data-panel-count', '1')).toHaveText('1')
      s.expect(Locator.attr('data-panel-loading')).toBeAbsent()
    }),
  )

  it.effect('a segmented filter marks the picked segment pressed and sends the value of the one pressed', () =>
    Effect.gen(function* () {
      const s = yield* HtmlScene.make(Sample, {})
      s.expect(Locator.attr('data-sample-level', '')).toHaveAttribute('aria-pressed', 'true')
      s.click(Locator.attr('data-sample-level', 'warn'))
      s.expect(Locator.attr('data-sample-level', 'warn')).toHaveAttribute('aria-pressed', 'true')
      s.expect(Locator.attr('data-sample-level', '')).toHaveAttribute('aria-pressed', 'false')
    }),
  )

  it.effect('a segment whose label is hidden keeps it as its name, and carries its tip', () =>
    Effect.gen(function* () {
      const s = yield* HtmlScene.make(Sample, {})
      s.expect(Locator.attr('data-sample-level', 'error')).toHaveAttribute('aria-label', 'Error')
      s.expect(Locator.attr('data-sample-level', 'error')).toHaveAttribute('data-tip', 'Only the errors')
      s.expect(Locator.attr('data-sample-level', 'error')).toHaveText('')
      s.expect(Locator.attr('data-sample-level', 'debug')).toHaveAttribute('aria-label', 'Debug')
      s.expect(Locator.attr('data-sample-level', 'debug')).toHaveText('Debug')
      s.expect(Locator.attr('data-sample-level', 'warn')).toHaveText('Warn')
    }),
  )
})
