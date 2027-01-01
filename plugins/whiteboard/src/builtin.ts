import { WhiteboardOptions } from './contracts.ts'

/**
 * The `whiteboard` built-in entry, as data (the runtime builds the registry entry from it, `distribution-entries.ts`).
 * Off by default: its eight verbs join every agent's tool list once it is on.
 */
export const whiteboardBuiltin = {
  id: 'whiteboard',
  description: 'Excalidraw whiteboards per thread and project: agents draw shapes, text and arrows, read boards back and export PNG or SVG.',
  enabledByDefault: false,
  config: WhiteboardOptions,
  manifest: {
    tags: ['ui', 'collaboration'] as const,
    area: 'general' as const,
    name: 'Whiteboard',
    capabilities: { operations: ['whiteboard.*'] },
  },
  load: async (config: WhiteboardOptions) => {
    const { whiteboardPlugin } = await import('./plugin.ts')
    return [whiteboardPlugin(config)]
  },
}
