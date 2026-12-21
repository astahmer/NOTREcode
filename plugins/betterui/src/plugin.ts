import { contribute } from '@notrecode/kernel/contribution'
import { definePlugin } from '@notrecode/kernel/plugin'
import { whenLoaded } from '@notrecode/kernel/when-loaded'
import { exposeTools } from '@notrecode/runtime-contracts/exposure'
import { contributeUi } from '@notrecode/runtime-contracts/ui'
import { migrate } from '@notrecode/storage'
import { Effect, Schema } from 'effect'
import { SqlClient } from 'effect/sql'
import { ProgramCheck } from './check.ts'
import { watchClosed } from './closed.ts'
import { betteruiCheck, betteruiClosedWatch, betteruiSavedList, betteruiSavedRemove, betteruiSavedSave, betteruiStateGet, betteruiStatePut, operations } from './contracts.ts'
import { entries as exposures } from './exposures.ts'
import { betteruiInstructions } from './instructions.ts'
import { BetterUiOptions } from './options.ts'
import { makeStore, migrations } from './store.ts'
import { uiEntries } from './ui-metadata.ts'

/**
 * BetterUI, ported from `rune-betterui` (MIT): agents draw interactive cards in hidden `<!--betterui` comments, the page renders
 * them (`./ui`), and this plugin keeps what outlives a page in its own SQLite tables (`store.ts`): each card's state
 * and answer per thread, the thread's shared `@` state and the cards a person pinned. Which cards a later message closed
 * is read from the thread's messages (`closed.ts`). Setup needs the `SqlClient` the entry point provides;
 * the instructions paragraph is on unless `instructions: false`.
 */
export const betteruiPlugin = (options: BetterUiOptions = {}) =>
  definePlugin({
    id: 'betterui',
    version: '0.1.0',
    operations,
    setup: Effect.gen(function* () {
      const settings = yield* Schema.decodeUnknownEffect(BetterUiOptions)(options)
      const sql = yield* SqlClient.SqlClient
      yield* migrate({ plugin: 'betterui', migrations })
      const store = makeStore(sql, { maxSaved: settings.maxSaved })

      return [
        contributeUi({ plugin: 'betterui', entries: [...uiEntries] }),
        whenLoaded(exposeTools({ name: 'betterui', entries: exposures })),
        contribute(betteruiCheck).impl({ name: 'lang', strength: 'default', run: input => Effect.sync(() => ProgramCheck.check(input.source)) }),
        contribute(betteruiStateGet).impl({ name: 'sqlite', strength: 'default', run: input => store.getState(input) }),
        contribute(betteruiStatePut).impl({ name: 'sqlite', strength: 'default', run: input => store.putState(input) }),
        contribute(betteruiClosedWatch).impl({ name: 'messages', strength: 'default', run: watchClosed }),
        contribute(betteruiSavedList).impl({ name: 'sqlite', strength: 'default', run: input => store.listSaved(input) }),
        contribute(betteruiSavedSave).impl({ name: 'sqlite', strength: 'default', run: input => store.save(input) }),
        contribute(betteruiSavedRemove).impl({ name: 'sqlite', strength: 'default', run: input => store.remove(input) }),
        ...(settings.instructions === false ? [] : [whenLoaded(betteruiInstructions())]),
      ]
    }),
  })
