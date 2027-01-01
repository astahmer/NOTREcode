import { definePlugin } from '@notrecode/kernel/plugin'
import { contributeUi } from '@notrecode/runtime-contracts/ui'
import { Effect } from 'effect'
import { headerDrawer, headerToggles, threadDetails } from './ui-metadata.ts'

/**
 * The t3code thread header's three toggles (thread details, terminal drawer, right panel) as one `thread.header` item.
 * Each button runs a page command the shell already has; the plugin adds no operation and stores nothing. It also fills
 * the thread's context region with t3code's details card (`threadDetails`).
 */
export const headerPlugin = () =>
  definePlugin({
    id: 'notret3-header',
    version: '0.1.0',
    setup: Effect.sync(() => [contributeUi({ plugin: 'notret3-header', entries: [headerDrawer, headerToggles, threadDetails] })]),
  })
