import { WorkstreamOptions } from './contracts.ts'

/**
 * The `workstream` built-in entry, as data (the runtime builds the registry entry from it, `distribution-entries.ts`).
 * On by default (daily-driver report 2026-12-08, H2): it spends nothing until someone opens it. Its setup is one
 * migration and its operations; the Work panel's code is an island, loaded the first time the panel opens, and the
 * thread card's `workstream.board` returns before reading the repository when the thread links no work node. It reads
 * the repository only when a person or an agent asks for the recap, the changelog, the check or the board.
 */
export const workstreamBuiltin = {
  id: 'workstream',
  description:
    'Workstreams, phases, plans and checklist items in markdown: a recap and a changelog computed from what landed, the check plans:check runs, and the work each thread is on as a card beside it.',
  enabledByDefault: true,
  config: WorkstreamOptions,
  manifest: {
    tags: ['collaboration'] as const,
    area: 'general' as const,
    name: 'Workstreams',
    capabilities: { operations: ['workstream.*', 'outside-sync.*'] },
  },
  // Imported lazily: a boot never evaluates the plugin until the entry is enabled.
  load: async (config: WorkstreamOptions) => {
    const { workstreamPlugin } = await import('./plugin.ts')
    return [workstreamPlugin(config)]
  },
}
