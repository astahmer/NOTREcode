import { RuntimeConfig } from '@notrecode/runtime-contracts/services'
import { ShareLinksOptions } from '@notrecode/share-links/contracts'
import { definePlugin } from '@notrecode/kernel/plugin'
import { Effect } from 'effect'
import { builtin, type BuiltinPlugin } from './builtins.ts'
import { loadPlugin } from './plugin-loader.ts'

/**
 * Read-only public links to a thread (`shareLinks.*`). Off by default: publishing a thread outside the installation is
 * opt-in, and nothing is ever shared automatically. The plugin stores only token hashes, spends nothing on its own, and
 * its page reads the thread as the person who created the link. A link is managed by its creator, or by the installation
 * owner the runtime configures.
 */
export const shareLinksBuiltin = (): BuiltinPlugin =>
  builtin({
    id: 'share-links',
    description: 'Read-only public links to a thread: one token per link, optional passphrase and expiry, redacted text-only pages.',
    enabledByDefault: false,
    // A switch turned on here means the installation shares (M34).
    people: true,
    config: ShareLinksOptions,
    manifest: {
      tags: ['collaboration', 'remote'],
      area: 'general',
      name: 'Share links',
      requires: { plugins: ['threads'] },
      capabilities: { operations: ['shareLinks.*'] },
    },
    // Imported only when the entry is enabled, so a boot that leaves it off never evaluates the plugin.
    load: async config => {
      const { shareLinksPlugin } = await loadPlugin('@notrecode/share-links')
      // The owner is the runtime's participant, known only at setup: keep the plugin's own identity and defer its setup.
      const plugin = shareLinksPlugin(config)
      return [
        definePlugin({
          id: plugin.id,
          version: plugin.version,
          operations: plugin.operations ?? [],
          setup: Effect.gen(function* () {
            const owner = (yield* RuntimeConfig).participant
            return yield* shareLinksPlugin({ ...config, owner }).setup
          }),
        }),
      ]
    },
  })
