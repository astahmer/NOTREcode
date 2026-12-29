import { PageCommands } from '@notrecode/runtime-contracts/page-commands'
import type { UiContribution } from '@notrecode/runtime-contracts/ui'
import { Schema } from 'effect'

/**
 * This thread's turn-end subscriptions, as a card of the thread's context column beside it (owner, 2026-12-18:
 * "would be better as right floating card like other thread-specific panels"). `watching` is what this thread hears,
 * `watchers` is who hears it; the card folds on its summary line and is one click from the thread it is about, where a
 * panel had to be opened on a thread first.
 */
export const subscriptionsCard = {
  _tag: 'ContextCard',
  plugin: 'thread-notify',
  id: 'subscriptions',
  title: 'Subscriptions',
  icon: 'now',
  rank: 330,
  query: { operation: 'threads.subscriptions', input: { thread: '{threadId}' } },
  // Neither side is work: nothing hears this thread and it hears nothing, so the card stays away.
  has: { field: 'watching' },
  summary: ['{count}'],
  rows: {
    list: 'watching',
    label: ['{title}', '{thread}'],
    detail: ['{origin}'],
    // The rows are `watching` only: what this thread hears. `watchers` is who hears it, read in the thread's own header.
    actions: [
      {
        id: 'unsubscribe',
        title: 'Stop',
        icon: 'close',
        command: 'page.threadnotify.unsubscribe',
        input: { threadId: '{thread}', subscriberThreadId: '{threadId}' },
      },
    ],
  },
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

/** Stops one thread hearing another, from its card's Stop button. A page calls outside any thread, so it names both. */
export const unsubscribeCommand = {
  _tag: 'PageCommand',
  plugin: 'thread-notify',
  id: 'page.threadnotify.unsubscribe',
  title: 'Stop hearing a thread',
  description: 'Stop the turn-end notices `subscriberThreadId` receives from `threadId`, as the Subscriptions card’s Stop button does.',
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
