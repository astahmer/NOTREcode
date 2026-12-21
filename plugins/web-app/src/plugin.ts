import { definePlugin } from '@notrecode/kernel/plugin'
import { contributeUi } from '@notrecode/runtime-contracts/ui'
import { Effect } from 'effect'
import { copyUrlCommand, copyUrlLauncher } from './ui-metadata.ts'

/**
 * The web UI this installation serves: the page itself goes to the server profile through the built-in's mount; the
 * plugin contributes the rail foot's Copy the NOTREcode URL. The servers this installation signs into are
 * `paired-servers`'; signing a browser in to this server is `web-auth`'s.
 */
export const webAppPlugin = () =>
  definePlugin({
    id: 'web-app',
    version: '0.1.0',
    setup: Effect.succeed([contributeUi({ plugin: 'web-app', entries: [copyUrlCommand, copyUrlLauncher] })]),
  })
