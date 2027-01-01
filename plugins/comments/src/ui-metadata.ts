import { PageCommands } from '@notrecode/runtime-contracts/page-commands'
import type { UiContribution } from '@notrecode/runtime-contracts/ui'
import { Schema } from 'effect'

/**
 * The comments' UI as data, in the shape `ui.contributions` lists, so the palette, WebMCP, a replay and the TUI read
 * what each part does without loading it.
 */

/**
 * Beside a message's Copy (`timeline.message.meta`): Comment, with the count of open discussions once there are any, and
 * the discussions in a popover (a sheet on a phone). Linear's and Figma's comment thread, GitHub's Resolve conversation.
 */
export const messageComments = {
  _tag: 'SlotItem',
  plugin: 'comments',
  slot: 'timeline.message.meta',
  id: 'comments.message',
  title: 'Comments',
  after: ['timestamps.message'],
  source: { _tag: 'Island', module: '@notrecode/comments/ui/message' },
} satisfies UiContribution

/**
 * At the end of a tool call's row (`timeline.tool.meta`): the same island on the call, quiet until the row is hovered or
 * holds an open discussion. GitHub's review comment on a line, here on what the agent did.
 */
export const toolComments = {
  _tag: 'SlotItem',
  plugin: 'comments',
  slot: 'timeline.tool.meta',
  id: 'comments.tool',
  title: 'Comments on a tool call',
  after: ['turn-summary.tool-meta'],
  source: { _tag: 'Island', module: '@notrecode/comments/ui/message' },
} satisfies UiContribution

/**
 * The commenter's Comment bar in the composer's place (multiplayer M8): it stands in for the shell's "View only" line
 * (`core:reader`) only when the panel's reader may comment and not send (`reader` is `comment`). GitHub Mobile's sticky
 * Comment bar; Google Docs' commenter, who comments where an editor types.
 */
export const commentBar = {
  _tag: 'SlotItem',
  plugin: 'comments',
  slot: 'thread.composer',
  id: 'comments.bar',
  title: 'Comment bar',
  replace: 'core:reader',
  when: [{ param: 'reader', equals: 'comment' }],
  source: { _tag: 'Island', module: '@notrecode/comments/ui/bar' },
} satisfies UiContribution

export const pageCommands = [
  {
    _tag: 'PageCommand',
    plugin: 'comments',
    id: 'page.comments.add',
    title: 'Comment on a message, a tool call or a line',
    description:
      'Comment on one message, one tool call (`toolCall`, its call id) or one line of a workspace file (`path` and `line`) of the focused thread, for the people sharing it (the agent never reads comments): a new discussion, or a reply when `replyTo` names a comment of it. Runs only when the person asked.',
    input: PageCommands.input(
      Schema.Struct({
        message: Schema.optionalKey(Schema.NonEmptyString),
        toolCall: Schema.optionalKey(Schema.NonEmptyString),
        path: Schema.optionalKey(Schema.NonEmptyString),
        line: Schema.optionalKey(Schema.Int.check(Schema.isGreaterThanOrEqualTo(1))),
        text: Schema.NonEmptyString,
        replyTo: Schema.optionalKey(Schema.NonEmptyString),
      }),
    ),
    authority: 'human',
    needsThread: true,
    run: {
      _tag: 'Operation',
      operation: 'comments.add',
      input: {
        thread: '{threadId}',
        message: '{input.message}',
        toolCall: '{input.toolCall}',
        path: '{input.path}',
        line: '{input.line}',
        text: '{input.text}',
        replyTo: '{input.replyTo}',
      },
    },
  },
  {
    _tag: 'PageCommand',
    plugin: 'comments',
    id: 'page.comments.resolve',
    title: 'Resolve a discussion',
    description: 'Resolve (`resolved: true`) or reopen one discussion of the focused thread, named by any of its comments. Runs only when the person asked.',
    input: PageCommands.input(Schema.Struct({ comment: Schema.NonEmptyString, resolved: Schema.Boolean })),
    authority: 'human',
    needsThread: true,
    run: { _tag: 'Operation', operation: 'comments.resolve', input: { thread: '{threadId}', comment: '{input.comment}', resolved: '{input.resolved}' } },
  },
  {
    _tag: 'PageCommand',
    plugin: 'comments',
    id: 'page.comments.edit',
    title: 'Edit a comment you wrote',
    description:
      'Change the words of one comment of the focused thread that the person wrote; it then reads edited and its earlier words are kept. Nobody edits another person’s comment. Runs only when the person asked.',
    input: PageCommands.input(Schema.Struct({ comment: Schema.NonEmptyString, text: Schema.NonEmptyString })),
    authority: 'human',
    needsThread: true,
    run: { _tag: 'Operation', operation: 'comments.edit', input: { thread: '{threadId}', comment: '{input.comment}', text: '{input.text}' } },
  },
] as const satisfies ReadonlyArray<UiContribution>
