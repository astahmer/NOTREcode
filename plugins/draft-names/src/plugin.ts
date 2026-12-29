import { definePlugin } from '@notrecode/kernel/plugin'
import { contributeUi } from '@notrecode/runtime-contracts/ui'
import { Effect } from 'effect'
import type { DraftNamesOptions } from './settings.ts'
import { draftNamesEntries } from './ui-metadata.ts'

/**
 * Names in drafts: the drawer above the message box asks which file or thread a draft means. The thread composer draws
 * only its `thread.composer.lead` slot; this plugin fills it with one island for the chosen `ask` mode, so with the
 * plugin off the composer is the same without the drawer.
 */
export const draftNamesPlugin = (options: DraftNamesOptions) =>
  definePlugin({
    id: 'draft-names',
    version: '0.1.0',
    setup: Effect.sync(() => [contributeUi({ plugin: 'draft-names', entries: draftNamesEntries(options.ask ?? 'files') })]),
  })
