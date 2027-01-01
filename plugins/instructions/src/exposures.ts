import type { Exposure } from '@notrecode/runtime-contracts/exposure'

/** The harness catalog’s instructions rows, moved next to the plugin that owns them (composition wave 6c). */
export const entries: ReadonlyArray<Exposure> = [
  { _tag: 'Tool', operation: 'instructions.list' },

  { _tag: 'Tool', operation: 'instructions.resolve' },
]

/**
 * The plugin's own tools: not former harness-catalog rows, so they stay when `mcp.defaultExposures` is off. `/init`
 * reaches every channel (CLI `notre instructions init`, agent and MCP tool `instructions_init`, web palette action).
 */
export const ownEntries: ReadonlyArray<Exposure> = [
  {
    _tag: 'Tool',
    operation: 'instructions.init',
    cli: { positional: [{ field: 'threadId', env: 'NOTRE_THREAD_ID' }] },
    render: {
      _tag: 'Text',
      lines: [
        { when: '{status|map:preview=1,*=}', lines: ['{hint}'] },
        { when: '{status|map:started=1,*=}', lines: ['started turn {runId} on {threadId}: asked the agent to write {path}'] },
      ],
    },
  },
]
