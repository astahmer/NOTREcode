import type { UiDeclaration } from '@notrecode/runtime-contracts/ui'

/**
 * The two islands prompt links adds: `shell.notices` reads a link once when the page mounts, resolves it and shows
 * what it could not apply; `thread.composer.start` applies the resolved draft to the new-thread composer without
 * sending it. On an existing thread the draft island waits until the new-thread page mounts.
 */
export const promptLinksEntries: ReadonlyArray<UiDeclaration> = [
  {
    _tag: 'SlotItem',
    plugin: 'notret3-prompt-links',
    slot: 'shell.notices',
    id: 'notret3-prompt-links.notice',
    title: 'Prompt link notice',
    source: { _tag: 'Island', module: '@notrecode/notret3-prompt-links/ui/landing' },
  },
  {
    _tag: 'SlotItem',
    plugin: 'notret3-prompt-links',
    slot: 'thread.composer.start',
    id: 'notret3-prompt-links.draft',
    title: 'Prompt link draft',
    when: [{ param: 'threadId', equals: '' }],
    source: { _tag: 'Island', module: '@notrecode/notret3-prompt-links/ui/draft' },
  },
]
