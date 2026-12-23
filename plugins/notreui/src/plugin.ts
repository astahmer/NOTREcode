import { contribute } from '@notrecode/kernel/contribution'
import { definePlugin } from '@notrecode/kernel/plugin'
import { whenLoaded } from '@notrecode/kernel/when-loaded'
import { DecisionCallers } from '@notrecode/runtime-contracts/decision-advice'
import { exposeTools } from '@notrecode/runtime-contracts/exposure'
import { contributeUi } from '@notrecode/runtime-contracts/ui'
import { messagesSend } from '@notrecode/threads/contracts'
import { migrate } from '@notrecode/storage'
import { Effect, Schema } from 'effect'
import { SqlClient } from 'effect/sql'
import { adviceOff, suggestComponents } from './component-advice.ts'
import { watchClosed } from './closed.ts'
import {
  notreuiCheck,
  notreuiClosedWatch,
  notreuiSavedList,
  notreuiSavedRemove,
  notreuiSavedSave,
  notreuiStateGet,
  notreuiStatePut,
  notreuiSuggest,
  operations,
} from './contracts.ts'
import { entries as exposures } from './exposures.ts'
import { notreuiInstructions } from './instructions.ts'
import { programCheck } from './lazy-check.ts'
import { NotreUiOptions } from './options.ts'
import { makeStore, migrations } from './store.ts'
import { attachUnsent } from './unsent.ts'
import { uiEntries } from './ui-metadata.ts'

/**
 * NOTREui, ported from `rune-betterui` (MIT): agents draw interactive cards in hidden `<!--notreui` comments, the page renders
 * them (`./ui`), and this plugin keeps what outlives a page in its own SQLite tables (`store.ts`): each card's state
 * and answer per thread, the thread's shared `@` state and the cards a person pinned. Which cards a later message closed
 * is read from the thread's messages (`closed.ts`). Setup needs the `SqlClient` the entry point provides;
 * the instructions paragraph is on unless `instructions: false`.
 */
export const notreuiPlugin = (options: NotreUiOptions = {}) =>
  definePlugin({
    id: 'notreui',
    version: '0.1.0',
    operations,
    setup: Effect.gen(function* () {
      const settings = yield* Schema.decodeUnknownEffect(NotreUiOptions)(options)
      const sql = yield* SqlClient.SqlClient
      yield* migrate({ plugin: 'notreui', migrations })
      const store = makeStore(sql, { maxSaved: settings.maxSaved })

      const advises = settings.componentAdvice === 'decide'

      return [
        DecisionCallers.declare({
          plugin: 'notreui',
          callers: [
            {
              id: 'components',
              operation: notreuiSuggest.id,
              question: 'Which kinds of component suit the data an agent describes?',
              setting: 'plugins.builtin.notreui.config.componentAdvice',
              active: advises,
            },
          ],
        }),
        contributeUi({ plugin: 'notreui', entries: [...uiEntries] }),
        whenLoaded(exposeTools({ name: 'notreui', entries: exposures })),
        contribute(notreuiCheck).impl({ name: 'lang', strength: 'default', run: input => Effect.map(programCheck, checker => checker.check(input.source)) }),
        contribute(notreuiSuggest).impl({ name: 'judge', strength: 'default', run: input => (advises ? suggestComponents(input) : Effect.succeed(adviceOff)) }),
        contribute(notreuiStateGet).impl({ name: 'sqlite', strength: 'default', run: input => store.getState(input) }),
        contribute(notreuiStatePut).impl({ name: 'sqlite', strength: 'default', run: input => store.putState(input) }),
        contribute(notreuiClosedWatch).impl({ name: 'messages', strength: 'default', run: watchClosed }),
        // What the person set on a card and never sent rides along with their next own message (`unsent.ts`).
        whenLoaded(contribute(messagesSend).prepare({ name: 'notreui-unsent', map: attachUnsent(store) })),
        contribute(notreuiSavedList).impl({ name: 'sqlite', strength: 'default', run: input => store.listSaved(input) }),
        contribute(notreuiSavedSave).impl({ name: 'sqlite', strength: 'default', run: input => store.save(input) }),
        contribute(notreuiSavedRemove).impl({ name: 'sqlite', strength: 'default', run: input => store.remove(input) }),
        ...(settings.instructions === false ? [] : [whenLoaded(notreuiInstructions({ advises }))]),
      ]
    }),
  })
