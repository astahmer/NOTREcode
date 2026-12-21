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
 * thread's title and where in it they are; a press jumps to their place, the row's eye follows them. It reads the page's one shared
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

/**
 * "Here now" on a phone (M17): the thread header is the phone's one top bar (no shell slot holds a global one), so a 44 px
 * chip there (the stack and the count) opens the same list in a bottom sheet. The same island as the sidebar's: the
 * header's `threadId` tells it apart. It draws nothing on a wider page, where the sidebar lists everyone, and nothing
 * while nobody is on another thread (this thread's own people are the watching chip's faces); pinned, after the watching chip, so a phone keeps it while the bar has room.
 */
export const hereNowChip = {
  _tag: 'SlotItem',
  plugin: 'presence',
  slot: 'thread.header.actions',
  id: 'presence.here-now-chip',
  title: 'Here now',
  pinned: true,
  after: ['presence.watching'],
  source: { _tag: 'Island', module: '@notrecode/presence/ui/here-now' },
} satisfies UiContribution

/**
 * Who is typing in the thread's composer (plan §8.1): "Lee is typing…" with their faces, in a fixed 20 px line just above
 * the composer card, read from the page's one `presence.overview` stream. Under the agent's dock rows (plan 100 to 350),
 * nearest the field: the one slot under the card (`thread.composer.meter`) is hidden on a phone.
 */
export const typingLine = {
  _tag: 'SlotItem',
  plugin: 'presence',
  slot: 'thread.composer.dock',
  id: 'presence.typing-line',
  rank: 900,
  title: 'Who is typing',
  requires: ['presence.overview'],
  source: { _tag: 'Island', module: '@notrecode/presence/ui/typing-line' },
} satisfies UiContribution

/**
 * The composer says its person types (plan §8.1): a hidden item inside the composer's form that sends `presence.typing`
 * on the field's edits and stops it on send. It reads keystrokes, never the text, so it works before a draft is shared.
 */
export const typingBeat = {
  _tag: 'SlotItem',
  plugin: 'presence',
  slot: 'thread.composer.binder',
  id: 'presence.typing-beat',
  rank: 60,
  title: 'Typing signal',
  requires: ['presence.typing'],
  source: { _tag: 'Island', module: '@notrecode/presence/ui/typing-beat' },
} satisfies UiContribution

/**
 * Where each other person reads (M19, D54): a 16 px avatar at the right of the message row they read, from the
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

/** Where an agent works (M19): its square on the tool call it runs, when `presence.whereabouts` names one. */
export const toolReadingMarks = {
  _tag: 'SlotItem',
  plugin: 'presence',
  slot: 'timeline.tool.meta',
  id: 'presence.tool-reading-marks',
  title: 'Which agent works here',
  source: { _tag: 'Island', module: '@notrecode/presence/ui/reading-marks' },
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

/**
 * Who sees you (M75) from the palette: the same `presence.setStatus` the people list, Settings › Presence and `notre
 * presence status` run, so a person can go invisible without first opening a thread's people list. A person's own
 * choice: an agent driving the page is refused (`human`).
 */
export const statusCommand = {
  _tag: 'PageCommand',
  plugin: 'presence',
  id: 'page.presence.status',
  title: 'Who sees you',
  description:
    'Sets who sees you on every thread: visible, hiding which thread you are on, or invisible (no avatar, Here now, reading mark nor typing for anyone else). Also whether others see you idle.',
  input: {
    type: 'object',
    properties: {
      status: { type: 'string', enum: ['visible', 'hide-where', 'invisible'], description: 'Who sees you.' },
      showIdle: { type: 'boolean', description: '`false`: others never see you faded or "idle".' },
    },
    additionalProperties: false,
  },
  authority: 'human',
  run: { _tag: 'Operation', operation: 'presence.setStatus', input: { status: '{input.status}', showIdle: '{input.showIdle}' } },
  palette: [
    { label: 'Go invisible', icon: 'eye', keywords: 'presence invisible hide offline appear away status', input: { status: 'invisible' } },
    { label: 'Hide where I am', icon: 'eye', keywords: 'presence hide where thread status private', input: { status: 'hide-where' }, onQuery: true },
    { label: 'Be visible', icon: 'eye', keywords: 'presence visible show online status', input: { status: 'visible' }, onQuery: true },
    { label: 'Don’t show when I’m idle', icon: 'eye', keywords: 'presence idle away faded status', input: { showIdle: false }, onQuery: true },
    { label: 'Show when I’m idle', icon: 'eye', keywords: 'presence idle away faded status', input: { showIdle: true }, onQuery: true },
  ],
} satisfies UiContribution

/**
 * Present's bar (M12): a 32 px line under the thread's header, never over the composer; it shrinks to a chip in the
 * header after 8 s. The thread's watching chip says what it draws. It sits in the conversation's own row under the header
 * (`thread.rail`'s region, before the rail: the one region there that does not scroll), so neither a long transcript
 * scrolls it away nor a short one, which sits at the composer, takes it down there; an open find row stays above it.
 */
export const presentBar = {
  _tag: 'SlotItem',
  plugin: 'presence',
  slot: 'thread.rail',
  id: 'presence.present-bar',
  title: 'Presenting',
  before: ['core:rail'],
  source: { _tag: 'Island', module: '@notrecode/presence/ui/present-bar' },
} satisfies UiContribution

/**
 * Settings › Presence (M21): the reader's "Agents" choice, grouped, all or hidden, stored per person on the server with
 * "Hide where I am". Here now's ⋯ menu is the shortcut to the same choice.
 */
export const presenceSettings = {
  _tag: 'SettingsSection',
  plugin: 'presence',
  id: 'presence.settings',
  title: 'Presence',
  group: 'plugins',
  category: 'people',
  rank: 3,
  icon: 'eye',
  keywords: 'presence agents here now grouped all hidden watching avatars approval invisible visible status idle',
  description: 'Who sees you (visible, hide where you are, invisible), whether they see you idle, and how agents show in Here now.',
  source: { _tag: 'Island', module: '@notrecode/presence/ui/settings' },
} satisfies UiContribution

/**
 * "← Back to where I was" (M22): for 10 s after a follow stops, a small chip floating at the top of the thread view the
 * follow left the page on opens the follower's own place again. In the conversation's row under the header beside
 * Present's bar (`thread.rail`, before the rail), so it never sits over the composer; it has no height there and floats.
 */
export const backChip = {
  _tag: 'SlotItem',
  plugin: 'presence',
  slot: 'thread.rail',
  id: 'presence.back-chip',
  title: 'Back to where I was',
  before: ['core:rail'],
  source: { _tag: 'Island', module: '@notrecode/presence/ui/back-chip' },
} satisfies UiContribution
