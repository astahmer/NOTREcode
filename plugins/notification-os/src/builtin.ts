import { definePlugin } from '@notrecode/kernel/plugin'
import { RuntimeConfig } from '@notrecode/runtime-contracts/services'
import { Effect } from 'effect'
import { OsNotificationsSettings } from './settings.ts'

/**
 * The `notification-os` built-in entry, as data (the runtime builds the registry entry from it, `distribution-entries.ts`).
 * OS notifications with one-click Approve / Deny for the person at this machine (the installation's participant). Off
 * by default: a popup interrupts the user and spawns a process. `notre plugins enable notification-os` on the machine
 * that runs `notre serve` inside a desktop session; a server with no session degrades to one warning and the inbox.
 */
export const notificationOsBuiltin = {
  id: 'notification-os',
  description:
    'OS notifications with one-click Approve / Deny for sign-in requests, through notify-send (Linux) or terminal-notifier / osascript (macOS), or forwarded to a phone or a mailbox through a command you configure.',
  enabledByDefault: false,
  config: OsNotificationsSettings,
  manifest: {
    tags: ['integrations'] as const,
    area: 'general' as const,
    name: 'OS notifications',
    requires: { plugins: ['inbox', 'threads', 'runs'] },
    capabilities: { permissions: ['process'] as const },
  },
  load: async (config: OsNotificationsSettings) => {
    const { osNotificationsPlugin } = await import('./plugin.ts')
    return [
      definePlugin({
        id: 'notification-os',
        version: '0.1.0',
        setup: Effect.gen(function* () {
          const runtimeConfig = yield* RuntimeConfig
          return yield* osNotificationsPlugin({
            recipient: runtimeConfig.participant,
            kinds: config.kinds,
            commands: config.commands,
            forward: config.forward,
          }).setup
        }),
      }),
    ]
  },
}
