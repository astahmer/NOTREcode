import type { UiDeclaration } from '@notrecode/runtime-contracts/ui'

/**
 * Where the drawer goes: the composer's `thread.composer.lead` slot, above the message box. One island per `ask` mode, so
 * the page loads only the one configured. The slot hands the item the thread, folder and host of the draft.
 */
export const draftNamesEntries = (ask: 'files' | 'all' | 'press'): ReadonlyArray<UiDeclaration> => [
  {
    _tag: 'SlotItem',
    plugin: 'draft-names',
    slot: 'thread.composer.lead',
    id: `draft-names.${ask}`,
    title: 'Names in drafts',
    source: { _tag: 'Island', module: `@notrecode/draft-names/ui/${ask}` },
  },
]
