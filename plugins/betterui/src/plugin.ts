import { definePlugin } from '@notrecode/kernel/plugin'
import { contributeUi } from '@notrecode/runtime-contracts/ui'
import { Effect } from 'effect'
import type { BetterUiOptions } from './options.ts'
import { uiEntries } from './ui-metadata.ts'

/**
 * STUB — the `server` swarm task completes this file: the operations of `contracts.ts` over this plugin's SQLite
 * tables (`store.ts`), their exposures (`exposures.ts`) and the instructions paragraph (`instructions.ts`).
 */
export const betteruiPlugin = (_options: BetterUiOptions = {}) =>
  definePlugin({
    id: 'betterui',
    version: '0.1.0',
    setup: Effect.succeed([contributeUi({ plugin: 'betterui', entries: [...uiEntries] })]),
  })
