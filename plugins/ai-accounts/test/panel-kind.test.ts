import { assert, describe, it } from '@effect/vitest'
import { contribute } from '@notrecode/kernel/contribution'
import { defineOperation } from '@notrecode/kernel/operation'
import { definePlugin } from '@notrecode/kernel/plugin'
import { Effect, Schema } from 'effect'
import Island from '../src/ui/panel.ts'
import * as uiMetadata from '../src/ui-metadata.ts'
import { accountsKernel } from './harness.ts'

/** The AI accounts panel kind as the shell reads it from `ui.contributions`: a panel nobody lists draws nothing. */

const uiContributions = defineOperation({
  id: 'ui.contributions',
  kind: 'query',
  input: Schema.Struct({ slot: Schema.optionalKey(Schema.String) }),
  output: Schema.Array(Schema.Unknown),
})

const uiSeam = definePlugin({
  id: 'ui-seam-fixture',
  version: '1.0.0',
  operations: [uiContributions],
  setup: Effect.succeed([contribute(uiContributions).impl({ name: 'empty', strength: 'default', run: () => Effect.succeed([]) })]),
})

const PanelKind = Schema.Struct({
  _tag: Schema.Literal('PanelKind'),
  plugin: Schema.String,
  id: Schema.String,
  multiple: Schema.optionalKey(Schema.Boolean),
  params: Schema.optionalKey(Schema.Array(Schema.String)),
  source: Schema.Struct({ _tag: Schema.String, module: Schema.optionalKey(Schema.String) }),
})

const PageItem = Schema.Struct({ _tag: Schema.String, plugin: Schema.Literal('ai-accounts'), id: Schema.String })

describe('AI accounts panel kind', () => {
  it.effect('ai-accounts contributes the panel kind, opened on an `account` and drawn by its own island', () =>
    Effect.gen(function* () {
      const { kernel } = yield* accountsKernel({ plugins: [uiSeam] })
      const entries = yield* kernel.invoke(uiContributions, {})
      const panels = entries.flatMap(raw => {
        const decoded = Schema.decodeUnknownOption(PanelKind)(raw)
        return decoded._tag === 'Some' && decoded.value.plugin === 'ai-accounts' ? [decoded.value] : []
      })
      assert.deepStrictEqual(
        panels.map(panel => [panel.id, panel.multiple, panel.params, panel.source.module]),
        [
          ['ai-accounts', true, ['account'], '@notrecode/ai-accounts/ui/panel'],
          ['ai-accounts-quota', true, undefined, '@notrecode/ai-accounts/ui/quota-view'],
        ],
      )
      assert.isDefined(Island.component)
    }).pipe(Effect.scoped),
  )

  it.effect('every page item the plugin defines reaches the page', () =>
    Effect.gen(function* () {
      const { kernel } = yield* accountsKernel({ plugins: [uiSeam] })
      const reached = (yield* kernel.invoke(uiContributions, {})).flatMap(raw => {
        const decoded = Schema.decodeUnknownOption(PageItem)(raw)
        return decoded._tag === 'Some' ? [`${decoded.value._tag} ${decoded.value.id}`] : []
      })
      const defined = Object.values(uiMetadata).flatMap(raw => {
        const decoded = Schema.decodeUnknownOption(PageItem)(raw)
        return decoded._tag === 'Some' ? [`${decoded.value._tag} ${decoded.value.id}`] : []
      })
      assert.includeMembers(reached, defined)
      assert.include(defined, 'SlotItem ai-accounts.status')
    }).pipe(Effect.scoped),
  )
})
