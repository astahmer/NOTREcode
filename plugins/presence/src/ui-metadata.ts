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
 * "Here now" (M17), under the thread list: each other person, then each agent, on a thread the reader can read, with the
 * thread's title and where in it they are; a press opens their thread and follows them. It reads the page's one shared
 * `presence.overview` stream, the rows' own, so it adds no server stream.
 */
export const hereNow = {
  _tag: 'SlotItem',
  plugin: 'presence',
  slot: 'sidebar.sections',
  id: 'presence.here-now',
  title: 'Here now',
  source: { _tag: 'Island', module: '@notrecode/presence/ui/here-now' },
} satisfies UiContribution
