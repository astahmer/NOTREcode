import * as NodeServices from '@effect/platform-node/NodeServices'
import { assert, describe, it } from '@effect/vitest'
import { contribute } from '@notrecode/kernel/contribution'
import { makeKernel } from '@notrecode/kernel/kernel'
import { definePlugin } from '@notrecode/kernel/plugin'
import { uiContributions } from '@notrecode/runtime-contracts/ui-contribution'
import { Effect } from 'effect'
import { notrecodexThemesBuiltin } from '../src/builtin.ts'
import { notrecodexThemesPlugin, themeCatalog } from '../src/index.ts'

/** `ui.contributions` with no entries: the base the layout plugin answers, which a theme declaration adds to. */
const layoutBase = definePlugin({
  id: 'layout',
  version: '1.0.0',
  operations: [uiContributions],
  setup: Effect.succeed([contribute(uiContributions).impl({ name: 'base', strength: 'default', run: () => Effect.succeed([]) })]),
})

describe('the NOTREcodex themes plugin', () => {
  it.effect('registers the Codex palette as a Theme UI contribution', () =>
    Effect.gen(function* () {
      const kernel = yield* makeKernel([layoutBase, notrecodexThemesPlugin()])
      const entries = yield* kernel.invoke(uiContributions, {})
      const themes = entries.filter(entry => entry.plugin === 'notrecodex-themes' && entry._tag === 'Theme')
      assert.deepStrictEqual(
        themes.map(theme => [theme._tag === 'Theme' ? theme.id : '', theme._tag === 'Theme' ? theme.title : '']),
        themeCatalog.map(theme => [theme.id, theme.title]),
      )
      assert.deepStrictEqual(
        themeCatalog.map(theme => theme.id),
        ['codex'],
      )
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  )

  it.effect('ships off by default in its built-in entry and loads the plugin on demand', () =>
    Effect.gen(function* () {
      assert.strictEqual(notrecodexThemesBuiltin.id, 'notrecodex-themes')
      assert.isFalse(notrecodexThemesBuiltin.enabledByDefault)
      const loaded = yield* Effect.promise(() => notrecodexThemesBuiltin.load())
      assert.deepStrictEqual(
        loaded.map(plugin => plugin.id),
        ['notrecodex-themes'],
      )
    }),
  )
})
