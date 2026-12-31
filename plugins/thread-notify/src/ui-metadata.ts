import { PageCommands } from '@notrecode/runtime-contracts/page-commands'
import type { UiContribution } from '@notrecode/runtime-contracts/ui'
import { Schema } from 'effect'

/** Both cards read one answer, again at each change of either side. */
const query = { operation: 'threads.subscriptions', input: { thread: '{threadId}' }, watch: 'threads.subscriptionsWatch' }

/** A row of either card: the thread at the other end, which a press opens, and why the two are paired. */
const rows = {
  label: ['{title}', '{thread}'],
  detail: ['{state} · {origin}', '{origin}'],
  open: { command: 'page.thread.open', input: { threadId: '{thread}', newTab: true } },
} as const

/** Mute or Resume, whichever the row's subscription can take, then Stop. `pair` names both ends: a page has no thread of its own. */
const actionsOn = (pair: { readonly threadId: string; readonly subscriberThreadId: string }) =>
  [
    { id: 'mute', title: 'Mute', busy: 'Muting…', command: 'page.threadnotify.mute', input: { ...pair, muted: true }, when: { field: 'muted', equals: false } },
    {
      id: 'resume',
      title: 'Resume',
      busy: 'Resuming…',
      command: 'page.threadnotify.mute',
      input: { ...pair, muted: false },
      when: { field: 'muted', equals: true },
    },
    { id: 'unsubscribe', title: 'Unsubscribe', busy: 'Unsubscribing…', icon: 'close', command: 'page.threadnotify.unsubscribe', input: pair },
  ] as const

/**
 * What this thread hears, as a card of the thread's context column beside it (owner, 2026-12-18: "would be better as
 * right floating card like other thread-specific panels"). It folds on its count and stays away while the thread hears
 * nothing.
 */
export const subscriptionsCard = {
  _tag: 'ContextCard',
  plugin: 'thread-notify',
  id: 'subscriptions',
  title: 'Subscriptions',
  icon: 'now',
  rank: 330,
  query,
  has: { field: 'watching' },
  summary: ['{count}'],
  rows: { ...rows, list: 'watching', actions: actionsOn({ threadId: '{thread}', subscriberThreadId: '{threadId}' }) },
} satisfies UiContribution

/** The other side: who hears this thread. A card holds one list and one test, so it is a card of its own. */
export const subscribersCard = {
  _tag: 'ContextCard',
  plugin: 'thread-notify',
  id: 'subscribers',
  title: 'Subscribers',
  icon: 'now',
  rank: 331,
  query,
  has: { field: 'watchers' },
  summary: ['{count}'],
  rows: { ...rows, list: 'watchers', actions: actionsOn({ threadId: '{threadId}', subscriberThreadId: '{thread}' }) },
} satisfies UiContribution

/**
 * Subscriptions (owner-approved 2026-12-05, now the card's own way in): the thread's ⋯ opens that thread, in whose
 * context column the card sits. Also a palette row and a WebMCP tool.
 */
export const subscriptionsCommand = {
  _tag: 'PageCommand',
  plugin: 'thread-notify',
  id: 'page.threadnotify.subscriptions',
  title: 'Subscriptions',
  description: 'Open this thread: its context column shows what it hears and who hears it.',
  input: PageCommands.input(Schema.Struct({ threadId: Schema.NonEmptyString })),
  authority: 'any',
  readOnly: true,
  run: { _tag: 'Operation', operation: 'threads.get', input: { thread: '{input.threadId}' } },
} satisfies UiContribution

/** Mutes or resumes one subscription, from either card's row: `threads.mute` lets a person name both ends, so only a person may. */
export const muteCommand = {
  _tag: 'PageCommand',
  plugin: 'thread-notify',
  id: 'page.threadnotify.mute',
  title: 'Mute or resume a subscription',
  description:
    'Stop `threadId` from waking `subscriberThreadId`, or let it again with `muted: false`, as Mute and Resume on the Subscriptions and Subscribers cards do. Its notices still arrive.',
  input: PageCommands.input(Schema.Struct({ threadId: Schema.NonEmptyString, subscriberThreadId: Schema.NonEmptyString, muted: Schema.Boolean })),
  authority: 'human',
  readOnly: false,
  run: { _tag: 'Operation', operation: 'threads.mute', input: { thread: '{input.subscriberThreadId}', target: '{input.threadId}', muted: '{input.muted}' } },
} satisfies UiContribution

/** Stops one thread hearing another, from its card's Stop button. A page calls outside any thread, so it names both. */
export const unsubscribeCommand = {
  _tag: 'PageCommand',
  plugin: 'thread-notify',
  id: 'page.threadnotify.unsubscribe',
  title: 'Unsubscribe from a thread',
  description: 'Unsubscribe from the turn-end notices `subscriberThreadId` receives from `threadId`, as the Subscriptions card’s Unsubscribe button does.',
  input: PageCommands.input(Schema.Struct({ threadId: Schema.NonEmptyString, subscriberThreadId: Schema.NonEmptyString })),
  authority: 'any',
  readOnly: false,
  run: { _tag: 'Operation', operation: 'threads.unsubscribe', input: { threadId: '{input.threadId}', subscriberThreadId: '{input.subscriberThreadId}' } },
} satisfies UiContribution

/** The card as an entry of a thread tab's menu and of the thread's ⋯ (a tab that is not a thread leaves it out). */
export const subscriptionsMenuItem = {
  _tag: 'MenuItem',
  plugin: 'thread-notify',
  id: 'subscriptions',
  menu: 'tab',
  title: 'Subscriptions',
  icon: 'now',
  command: 'page.threadnotify.subscriptions',
  input: { threadId: '{threadId}' },
} satisfies UiContribution

/**
 * A notice from another thread (`timeline.part:thread-notify.notice`), drawn as one quiet row with a fold for
 * consecutive notices from the same thread (the same row pattern as subagent results).
 */
export const threadNoticeItem = {
  _tag: 'SlotItem',
  plugin: 'thread-notify',
  slot: 'timeline.part:thread-notify.notice',
  id: 'thread-notify.notice',
  title: 'Thread notices',
  group: true,
  source: { _tag: 'Island', module: '@notrecode/thread-notify/ui/thread-notice' },
} satisfies UiContribution
