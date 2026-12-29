import type { Exposure } from '@notrecode/runtime-contracts/exposure'

/** The harness catalog’s prompt-stash rows, moved next to the plugin that owns them (composition wave 6c). */
export const entries: ReadonlyArray<Exposure> = [
  { _tag: 'Tool', operation: 'prompts.list' },

  { _tag: 'Tool', operation: 'prompts.save' },

  { _tag: 'Tool', operation: 'prompts.remove', destructive: true },

  {
    _tag: 'View',
    operation: 'prompts.history',
    reason: 'the message box offers a person what they wrote before: every thread of theirs at once is nothing an agent asks for',
  },
]
