import type { UiContribution } from '@notrecode/runtime-contracts/ui'
import type { StarterScreens } from './screens.ts'

/**
 * The empty thread's starter tasks, above its composer card: in the composer region after the send notices and before the
 * card. Only a new thread (`threadId` empty) whose first-run card is gone (`firstRun` `done`, the shell's word for "the
 * card handed over") draws it, so a thread that exists and the first-run page load none of its code. On `phone` screens a
 * wide page loads none of it either.
 */
export const startersSlot = (screens: StarterScreens) =>
  ({
    _tag: 'SlotItem',
    plugin: 'starters',
    slot: 'thread.composer',
    id: 'starters.tasks',
    title: 'Starter tasks',
    after: ['core:notices'],
    before: ['core:composer'],
    when: [
      { param: 'threadId', equals: '' },
      { param: 'firstRun', equals: 'done' },
      // The folder of a new thread on a paired server is that server's: this one has nothing to say about it.
      { param: 'host', equals: '' },
      ...(screens === 'phone' ? [{ param: 'phone', equals: 'true' }] : []),
    ],
    requires: ['starters.list'],
    source: { _tag: 'Island', module: '@notrecode/starters/ui/starters' },
  }) satisfies UiContribution

/**
 * The project's starter tasks on the new-thread draft (VISION §2.14), as data: each row shows its title and a pick
 * writes its prompt into the empty composer, never sending it. The TUI draws the rows above its composer on ctrl+1..3.
 */
export const starterSuggestions = {
  _tag: 'DraftSuggestion',
  plugin: 'starters',
  id: 'tasks',
  title: 'starter tasks',
  query: { operation: 'starters.list', input: {} },
  list: 'tasks',
  row: { id: 'id', label: 'title', insert: 'prompt' },
} satisfies UiContribution
