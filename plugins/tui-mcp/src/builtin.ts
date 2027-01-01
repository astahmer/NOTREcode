import { TuiMcpOptions } from './contracts.ts'

/**
 * The terminal channel (`tui.pair`): a running `notre tui` pairs itself on its own authenticated connection and shows the
 * lease in its status line, so an agent can inspect and drive the terminal — the same shape WebMCP gives the browser. On
 * by default: setup does no I/O and starts no fiber, and `tui-mcp.pairing` turns it off.
 */
export const tuiMcpBuiltin = {
  id: 'tui-mcp',
  description:
    'Terminal channel: a running `notre tui` pairs itself, and an agent drives its screens, threads, composer and palette actions.',
  enabledByDefault: true,
  config: TuiMcpOptions,
  manifest: {
    tags: ['ui'] as const,
    area: 'general' as const,
    name: 'Terminal channel',
    hosts: ['tui'] as const,
    capabilities: { operations: ['tui.*'] },
  },
  load: async (config: TuiMcpOptions) => {
    const { makeTuiMcpPlugin } = await import('./plugin.ts')
    return [makeTuiMcpPlugin(config)]
  },
}
