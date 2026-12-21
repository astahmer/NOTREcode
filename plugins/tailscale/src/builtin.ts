import { definePlugin } from '@notrecode/kernel/plugin'
import { whenLoaded } from '@notrecode/kernel/when-loaded'
import { exposeTools } from '@notrecode/runtime-contracts/exposure'
import { Effect } from 'effect'
import { TailscaleOptions } from './options.ts'

/**
 * The `tailscale` built-in entry, as data (the runtime builds it with its own `builtin()`, `distribution-entries.ts`).
 * Off by default (writing plugins, rule 1): it spawns a CLI and reads the owner's tailnet, so it turns on when asked, not
 * at boot. Nothing else imports this package: drop and paired-servers expose generic seams it contributes to.
 */
export const tailscaleBuiltin = {
  id: 'tailscale',
  description:
    'Tailscale: the machines on this tailnet (online first, this Mac left out), this notrecode served over HTTPS on the tailnet when asked, and Taildrop as a drop target. It runs only `tailscale status`, `serve` and `file cp`; never funnel.',
  enabledByDefault: false,
  config: TailscaleOptions,
  manifest: {
    tags: ['remote', 'integrations'] as const,
    area: 'advanced' as const,
    name: 'Tailscale',
    capabilities: { operations: ['tailscale.*'], permissions: ['process'] as const },
  },
  // The plugin stays lazily imported: a boot never evaluates it until the entry is enabled.
  load: async (config: TailscaleOptions) => {
    const { makeTailscalePlugin } = await import('./plugin.ts')
    const plugin = makeTailscalePlugin(config)
    const { tailscaleMachines, tailscaleServeStart, tailscaleServeStatus, tailscaleServeStop } = await import('./contracts.ts')
    const exposure = whenLoaded(
      exposeTools({
        name: 'tailscale',
        entries: [
          {
            _tag: 'Tool',
            operation: tailscaleMachines.id,
            title: 'Tailnet machines',
            cli: { positional: [] },
            render: {
              _tag: 'Table',
              rows: 'machines',
              columns: [
                { label: 'MACHINE', value: '{name}' },
                { label: 'OS', value: '{os}' },
                { label: 'ADDRESS', value: '{address}' },
                { label: 'LAST SEEN', value: '{lastSeen|time}' },
              ],
              empty: 'no other machine is on this tailnet',
              after: ['[[tailnet {tailnet}]]', { status: 'this machine: {self.name} · {self.address}' }],
            },
          },
          {
            _tag: 'Tool',
            operation: tailscaleServeStatus.id,
            title: 'Tailnet serve',
            cli: { capabilities: [] },
            render: {
              _tag: 'Table',
              rows: 'entries',
              columns: [
                { label: 'PORT', value: '{httpsPort}' },
                { label: 'URL', value: '{url}' },
                { label: 'PROXIES', value: '{target}' },
                { label: 'OURS', value: '{mine|map:true=yes,false=no}' },
              ],
              empty: 'nothing is served on this tailnet',
              after: ['{funnelOn|map:true=Funnel is on (read-only here),false=no Funnel}'],
            },
          },
          {
            _tag: 'Tool',
            operation: tailscaleServeStart.id,
            title: 'Turn on HTTPS on your tailnet',
            cli: { capabilities: [] },
            render: { _tag: 'Text', lines: ['{url}'] },
          },
          {
            _tag: 'Tool',
            operation: tailscaleServeStop.id,
            title: 'Stop serving notrecode on the tailnet',
            cli: { capabilities: [] },
            render: { _tag: 'Text', lines: ['{stopped|map:true=stopped,false=it was not serving}'] },
          },
        ],
      }),
    )
    return [definePlugin({ ...plugin, setup: plugin.setup.pipe(Effect.map(contributions => [...contributions, exposure])) })]
  },
}
