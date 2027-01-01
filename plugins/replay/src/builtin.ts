import { ReplayOptions } from './contracts.ts'

/**
 * The `replay` built-in entry, as data (the runtime builds the registry entry from it, `distribution-entries.ts`). On by
 * default: it contributes the `notre replay` commands only, and costs nothing until someone records or plays a session.
 */
export const replayBuiltin = {
  id: 'replay',
  description: 'Record a terminal session to a .notrereplay file and play it back offline, reaching no server, socket or file.',
  enabledByDefault: true,
  config: ReplayOptions,
  manifest: {
    tags: ['ui'] as const,
    area: 'general' as const,
    name: 'Replay',
    requires: { plugins: ['threads', 'runs', 'agent-loop'] },
  },
  load: async () => [],
}
