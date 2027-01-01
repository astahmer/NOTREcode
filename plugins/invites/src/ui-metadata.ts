import { shareLinksList } from '@notrecode/share-links/contracts'
import { PageCommands } from '@notrecode/runtime-contracts/page-commands'
import type { UiContribution } from '@notrecode/runtime-contracts/ui'
import { Schema } from 'effect'

/**
 * Share, in the thread header (multiplayer M8, rebuilt in owner round 38): the one place to invite — Copy link, invite by
 * name, everyone with access with their role, and who approves others' agent changes. Pinned, so a phone keeps it
 * mounted; the thread's ⋯ has its row there (`shareThreadMenuItem`, plugin-manager). It draws nothing for a person who may not manage the thread.
 */
export const shareButton = {
  _tag: 'SlotItem',
  plugin: 'invites',
  slot: 'thread.header.actions',
  id: 'invites.share',
  title: 'Share',
  pinned: true,
  source: { _tag: 'Island', module: '@notrecode/invites/ui/share' },
} satisfies UiContribution

/**
 * "Share from here" (multiplayer M23): opens Share on its Publish tab with the range starting at the message picked. A
 * page event, so nothing reaches the server until the person publishes; Share ignores it in a thread they may not manage.
 * It needs share-links (the Publish tab is its page): the palette and the message menu offer it only while that is on.
 */
export const publishFromCommand = {
  _tag: 'PageCommand',
  plugin: 'invites',
  id: 'page.invites.publish',
  title: 'Share from here',
  description:
    "Open Share on its Publish tab with the public page's range starting at this message: nothing is published until the person presses Publish. Runs only when the person asked.",
  input: PageCommands.input(Schema.Struct({ threadId: Schema.NonEmptyString, messageId: Schema.NonEmptyString })),
  authority: 'human',
  requires: [shareLinksList.id],
  run: { _tag: 'PageEvent', event: 'notre:share-publish', input: { threadId: '{input.threadId}', messageId: '{input.messageId}' } },
} satisfies UiContribution

/** The message menu's row for it. */
export const publishFromMessage = {
  _tag: 'MenuItem',
  plugin: 'invites',
  id: 'share-from-here',
  menu: 'message',
  title: 'Share from here',
  icon: 'globe',
  command: 'page.invites.publish',
  input: { threadId: '{threadId}', messageId: '{messageId}' },
  requires: [shareLinksList.id],
} satisfies UiContribution
