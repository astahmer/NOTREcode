import { definePlugin } from '@notrecode/kernel/plugin'
import { contributeUi } from '@notrecode/runtime-contracts/ui'
import { Effect } from 'effect'
import { themeCatalog } from './catalog.ts'

/**
 * The NOTREclaude themes as UI contributions: Settings › Appearance lists each one and paints it from its colours.
 * Turning the plugin off leaves the built-in themes.
 */
export const notreclaudeThemesPlugin = () =>
  definePlugin({
    id: 'notreclaude-themes',
    version: '0.1.0',
    setup: Effect.succeed([contributeUi({ plugin: 'notreclaude-themes', entries: themeCatalog })]),
  })
