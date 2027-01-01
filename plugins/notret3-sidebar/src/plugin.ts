import { definePlugin } from '@notrecode/kernel/plugin'
import { contributeUi } from '@notrecode/runtime-contracts/ui'
import { Effect } from 'effect'
import { pullRequestsFoot, sidebarPanel, usageFoot } from './ui-metadata.ts'

/**
 * t3code's thread sidebar as one panel kind the NOTREt3 layout preset puts in the left dock. It reads `threads.list` and
 * `threads.facts` and runs the page's own commands; the plugin adds no operation and stores nothing.
 */
export const sidebarPlugin = () =>
  definePlugin({
    id: 'notret3-sidebar',
    version: '0.1.0',
    setup: Effect.sync(() => [contributeUi({ plugin: 'notret3-sidebar', entries: [sidebarPanel, pullRequestsFoot, usageFoot] })]),
  })
