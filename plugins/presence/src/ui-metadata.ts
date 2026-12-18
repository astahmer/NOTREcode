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
 * Where each other person reads (M17, D54): a 16 px avatar at the right of the message row they read, from the
 * `presence.changed` stream the header chip follows. A reading place, not a cursor; a press follows them.
 */
export const readingMarks = {
  _tag: 'SlotItem',
  plugin: 'presence',
  slot: 'timeline.message.meta',
  id: 'presence.reading-marks',
  title: 'Who is reading here',
  source: { _tag: 'Island', module: '@notrecode/presence/ui/reading-marks' },
} satisfies UiContribution

/** Where an agent works (M17): its square on the tool call it runs, when `presence.whereabouts` names one. */
export const toolReadingMarks = {
  _tag: 'SlotItem',
  plugin: 'presence',
  slot: 'timeline.tool.meta',
  id: 'presence.tool-reading-marks',
  title: 'Which agent works here',
  source: { _tag: 'Island', module: '@notrecode/presence/ui/reading-marks' },
} satisfies UiContribution
