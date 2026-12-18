import type { UiContribution } from '@notrecode/runtime-contracts/ui'

/**
 * Who else watches the thread, in its header (owner round 40): an avatar stack that opens the people list and follows
 * one of them. An island, so the page loads `./ui/watching` only where a thread header draws it. Drawn, it renews this
 * page's watch: a phone's header keeps it out of the ⋯ (`pinned`).
 */
export const watchingChip = {
  _tag: 'SlotItem',
  plugin: 'presence',
  slot: 'thread.header.actions',
  id: 'presence.watching',
  title: 'Watching',
  pinned: true,
  source: { _tag: 'Island', module: '@notrecode/presence/ui/watching' },
} satisfies UiContribution

/**
 * Who else is on a thread, on its row in the thread list (M11, D20: the lowest presence priority, so the quietest): up
 * to three small faces and "+N", people as circles in their profile colour, agents as squares with their glyph (D39,
 * D45). Every row of a page reads one shared `presence.overview` stream.
 */
export const rowAvatars = {
  _tag: 'SlotItem',
  plugin: 'presence',
  slot: 'thread.row.badges',
  id: 'presence.row-avatars',
  title: 'Who is here',
  source: { _tag: 'Island', module: '@notrecode/presence/ui/row-avatars' },
} satisfies UiContribution

/**
 * Present (M12, spotlight) as a typed page command: the palette's Present and Stop presenting tell this page's watching
 * chips (`notre:presence.present`, `ui/present.ts`), as the chip's own Present and Stop do. Everyone else on the thread is
 * offered to follow, never made to (D7). A person presents; an agent is refused (`human`).
 */
export const presentCommand = {
  _tag: 'PageCommand',
  plugin: 'presence',
  id: 'page.presence.present',
  title: 'Present',
  description:
    'Starts or stops presenting this thread: everyone else on it sees "<you> is presenting · Follow / Ignore", and those who follow are taken along to each thread you open. Escape or Stop ends it, and so does hiding where you are.',
  input: {
    type: 'object',
    properties: { on: { type: 'boolean', description: '`true` starts presenting, `false` stops.' } },
    required: ['on'],
    additionalProperties: false,
  },
  authority: 'human',
  needsThread: true,
  run: { _tag: 'PageEvent', event: 'notre:presence.present', input: { on: '{input.on}' } },
  palette: [
    { label: 'Present', icon: 'eye', keywords: 'present presenting spotlight follow me share screen', input: { on: true } },
    { label: 'Stop presenting', icon: 'close', keywords: 'present presenting spotlight stop', input: { on: false }, onQuery: true },
  ],
} satisfies UiContribution
