import { PageCommands } from '@notrecode/runtime-contracts/page-commands'
import type { UiContribution } from '@notrecode/runtime-contracts/ui'
import { Schema } from 'effect'

/**
 * The Subscriptions panel as data (`plans/work/plugin-ui.md` §7): the palette opens it, and the shell loads its code
 * only then, from the plugin's own `./ui/subscriptions` export — nothing of the panel is in the page's entry chunk.
 *
 * `multiple: true`: two subscriptions panels are two independent picks (their own thread, their own armed row), which is
 * what a second panel of one kind means (writing plugins, rule 7).
 */
export const subscriptionsPanel = {
  _tag: 'PanelKind',
  plugin: 'thread-notify',
  id: 'subscriptions',
  title: 'Subscriptions',
  category: 'people',
  description: 'Which threads hear a thread finish.',
  icon: 'now',
  multiple: true,
  // The thread it opens on, when a link or the thread's ⋯ names one; bare, it opens on the newest thread.
  params: ['thread'],
  source: { _tag: 'Island', module: '@notrecode/thread-notify/ui/subscriptions' },
} satisfies UiContribution

/**
 * Subscriptions… (owner-approved 2026-12-05): the panel bound to one thread, the way Slack's channel menu opens its
 * notification settings for that one channel. Also a palette row and a WebMCP tool.
 */
export const subscriptionsCommand = {
  _tag: 'PageCommand',
  plugin: 'thread-notify',
  id: 'page.threadnotify.subscriptions',
  title: 'Subscriptions…',
  description: 'Open the Subscriptions panel on one thread: what it hears, who hears it, and subscribing it to another thread.',
  input: PageCommands.input(Schema.Struct({ threadId: Schema.NonEmptyString })),
  authority: 'any',
  readOnly: true,
  run: { _tag: 'OpenPanel', kind: 'subscriptions', params: { thread: '{input.threadId}' } },
} satisfies UiContribution

/** The command as an entry of a thread tab's menu and of the thread's ⋯ (a tab that is not a thread leaves it out). */
export const subscriptionsMenuItem = {
  _tag: 'MenuItem',
  plugin: 'thread-notify',
  id: 'subscriptions',
  menu: 'tab',
  title: 'Subscriptions…',
  icon: 'now',
  command: 'page.threadnotify.subscriptions',
  input: { threadId: '{threadId}' },
} satisfies UiContribution
