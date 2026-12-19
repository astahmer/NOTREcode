import { UiSchema } from '@effect/ui'
import { Html } from '@effect/ui/html'
import { HtmlScene } from '@effect/ui/html/testing'
import { Locator } from '@effect/ui/testing'
import { assert, describe, it } from '@effect/vitest'
import { Effect, Option, Schema } from 'effect'
import { HintActions } from '../src/hint-actions.ts'
import { PanelParts } from '../src/panel.ts'

/**
 * The owner's rule (2026-12-19): an error that tells a person what to do offers the button that does it. Every failed
 * read drawn with `PanelParts.error` gets the steps its text names as buttons the page runs (`page.hint.run`), so none of
 * its callers has to wire one.
 */

const Props = Schema.Struct({ message: Schema.String, recovery: Schema.optionalKey(Schema.String) })

const Failed = Html.component({ name: 'HintFailed', props: Props, model: Schema.Null, message: UiSchema.TaggedEnum({ Retried: {} }) }).make({
  init: $ => $.set(null),
  update: { Retried: $ => $.set(null) },
  view: h =>
    PanelParts.error(h, {
      message: h.props.message,
      ...(h.props.recovery === undefined ? {} : { recovery: h.props.recovery }),
    }),
})

describe('PanelParts.error offers the steps its text names', () => {
  it.effect('a one-line error that names a command draws its button, carrying the step the page runs', () =>
    Effect.gen(function* () {
      const s = yield* HtmlScene.make(Failed, { message: 'the runs plugin is off: turn it on with `notre plugins enable runs`' })
      const carried = HintActions.encode({ _tag: 'PluginEnable', plugin: 'runs' })
      s.expect(Locator.attr(HintActions.attribute, carried)).toHaveText('Enable runs')
      assert.deepStrictEqual(Option.getOrUndefined(HintActions.decode(carried)), { _tag: 'PluginEnable', plugin: 'runs' })
    }),
  )

  it.effect('a recovery that names two steps draws both, in order', () =>
    Effect.gen(function* () {
      const s = yield* HtmlScene.make(Failed, {
        message: 'Search failed',
        recovery: 'Run `notre plugins enable web-search`, then `notre config set web-search.provider "brave"`.',
      })
      s.expect(Locator.attr('data-hint-actions')).toHaveText('Enable web-searchSet web-search.provider')
      s.expect(Locator.attr(HintActions.attribute, HintActions.encode({ _tag: 'ConfigSet', key: 'web-search.provider', value: '"brave"' }))).toHaveText(
        'Set web-search.provider',
      )
    }),
  )

  it('reads nothing from a value that is not a step', () => {
    assert.isTrue(Option.isNone(HintActions.decode('{"_tag":"Format"}')))
    assert.isTrue(Option.isNone(HintActions.decode(null)))
  })

  it.effect('an error that names no step, or only a placeholder, draws no button', () =>
    Effect.gen(function* () {
      const s = yield* HtmlScene.make(Failed, { message: 'Enable it with `notre plugins enable <plugin>`.' })
      s.expect(Locator.attr(HintActions.attribute)).toBeAbsent()
    }),
  )
})
