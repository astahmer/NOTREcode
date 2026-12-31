import { definePlugin } from '@notrecode/kernel/plugin'
import { PluginControl } from '@notrecode/runtime-contracts/services'
import { Effect } from 'effect'
import { LeftoversSettings } from './settings.ts'

/**
 * The `leftovers` built-in entry, as data (the runtime builds the registry entry from it, `distribution-entries.ts`).
 * `leftovers.list` / `leftovers.remove` (`notre leftovers`): orphaned processes, thread workspaces whose thread is
 * archived or gone, parked runs and expired artifacts, each removed through the operation that owns it. On by default:
 * nothing runs until it is called, and its module is imported only when enabled.
 */
export const leftoversBuiltin = {
  id: 'leftovers',
  description:
    'What the installation no longer needs: leftover processes, thread workspaces of archived or deleted threads, parked runs, expired artifacts, and anything a starter recorded as owned whose owner is gone. One preview, and a removal that only touches what the preview still shows; processes are stopped through processes.stop, never by pid, and an owned record is only removed on the proof it carries.',
  enabledByDefault: true,
  config: LeftoversSettings,
  manifest: {
    tags: ['storage', 'observability'] as const,
    area: 'data' as const,
    capabilities: {
      operations: [
        'leftovers.list',
        'leftovers.preview',
        'leftovers.inspect',
        'leftovers.land',
        'leftovers.abandon',
        'leftovers.keepCopy',
        'leftovers.openSaved',
        'leftovers.lastCleanup',
        'leftovers.remove',
      ],
      permissions: ['fs'] as const,
    },
  },
  load: async (config: LeftoversSettings) => {
    const [{ leftoversPlugin }, { leftoverKinds }] = await Promise.all([import('./plugin.ts'), import('./contracts.ts')])
    return [
      definePlugin({
        id: 'leftovers',
        version: '0.1.0',
        operations: leftoversPlugin(config).operations ?? [],
        setup: Effect.gen(function* () {
          const active = yield* (yield* PluginControl).active
          // These default kinds are listed by one plugin each: without it they would answer `unavailable` on every
          // installation, a row nobody can act on.
          const ownerOf = new Map<string, string>([
            ['worker-run', 'fleet'],
            ['trigger', 'triggers'],
            ['keeper-spool', 'agent-runtimes'],
            ['keeper-log', 'agent-runtimes'],
            ['claude-transcript', 'agent-runtimes'],
            ['node-compile', 'disk'],
            ['cli-commands', 'disk'],
          ])
          const kinds =
            config.kinds ??
            leftoverKinds.filter(kind => {
              const owner = ownerOf.get(kind)
              return owner === undefined || active.builtin.includes(owner)
            })

          return yield* leftoversPlugin({ ...config, kinds }).setup
        }),
      }),
    ]
  },
}
