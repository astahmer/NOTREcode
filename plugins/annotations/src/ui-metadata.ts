import { PageCommands } from '@notrecode/runtime-contracts/page-commands'
import type { UiContribution } from '@notrecode/runtime-contracts/ui'
import { Schema } from 'effect'

/**
 * The annotations' UI as data, in the shape `ui.contributions` lists, so the palette, WebMCP, a replay and the TUI read
 * what each part does without loading it.
 */

/**
 * The selection layer of a thread's timeline (`thread.body`, after the timeline): the Annotate action beside a selected
 * passage, the comment box, the drafts' highlights with their numbered margin pins, and the passage a reveal shows. Any
 * posted message is annotated, a person's as an agent's (multiplayer D53): the quote names the message it was taken from.
 * A viewer only reads, so the layer draws only for a reader who may comment or send (`reader` is `view` for a viewer).
 */
export const selectionLayer = {
  _tag: 'SlotItem',
  plugin: 'annotations',
  slot: 'thread.body',
  id: 'annotations.layer',
  after: ['core:timeline'],
  title: 'Annotations',
  // A new thread has no passage to quote: its page neither draws the layer nor loads it (`threadScope`, thread-regions.ts).
  when: [
    { param: 'reader', not: 'view' },
    { param: 'scope', not: 'draft' },
  ],
  source: { _tag: 'Island', module: '@notrecode/annotations/ui/layer' },
} satisfies UiContribution

/** "3 annotations" in the composer's attachment row, beside the images: opens the numbered list. */
export const composerChip = {
  _tag: 'SlotItem',
  plugin: 'annotations',
  slot: 'thread.composer.attachments',
  id: 'annotations.chip',
  // The drafts' words lead the row, the images follow (DSH's order).
  before: ['core:files'],
  title: 'Annotations',
  // Annotations belong to a thread with turns: a new thread's composer neither draws the chip nor loads it.
  when: [{ param: 'scope', not: 'draft' }],
  source: { _tag: 'Island', module: '@notrecode/annotations/ui/chip' },
} satisfies UiContribution

/** The list on its own, beside the thread: the drafts numbered, each with its passage, its comment, edit and delete. */
export const annotationsPanel = {
  _tag: 'PanelKind',
  plugin: 'annotations',
  id: 'annotations',
  title: 'Annotations',
  category: 'work',
  description: 'The passages you quoted in this thread, with your comments, waiting for your next message.',
  icon: 'chat',
  params: ['threadId'],
  // An overlay layer over the thread, drawn in the pane's own coordinates.
  pageColumn: false,
  opensIn: 'beside',
  paletteLabel: 'Show annotations',
  source: { _tag: 'Island', module: '@notrecode/annotations/ui/panel' },
} satisfies UiContribution

/**
 * The context column's Annotations card (owner 2026-12-17, item 2; Figma's and GitHub's pending review comments): the
 * passages the person quoted and is about to send, each one press from its place in the thread, with Send for a person
 * who may send to the agent (`canSend`), and Send to people in its place for a commenter (`canDiscuss`, multiplayer M15),
 * whose drafts become discussions on their lines and never reach the agent. Only while
 * there are drafts: an empty card says nothing a composer chip does not.
 */
export const annotationsCard = {
  _tag: 'ContextCard',
  plugin: 'annotations',
  id: 'annotations',
  title: 'Annotations',
  icon: 'chat',
  rank: 350,
  query: { operation: 'annotations.list', input: { threadId: '{threadId}' }, watch: 'annotations.watch' },
  has: { field: 'annotations' },
  summary: ['{count|plural:annotation|annotations} to send'],
  rows: {
    list: 'annotations',
    label: ['{text}'],
    detail: ['{comment}'],
    open: { command: 'page.annotations.reveal', input: { id: '{id}' } },
  },
  actions: [
    { id: 'send', title: 'Send', icon: 'arrowUp', command: 'page.annotations.send', input: {}, when: { field: 'canSend' }, primary: true },
    {
      id: 'discuss',
      title: 'Send to people',
      icon: 'chat',
      command: 'page.annotations.discuss',
      input: {},
      when: { field: 'canDiscuss' },
      primary: true,
    },
    { id: 'list', title: 'Show all', command: 'page.annotations.list', input: {}, quiet: true },
  ],
} satisfies UiContribution

const thread = { threadId: '{threadId}' }

/**
 * Reply on a message's ⋯ (and beside Copy under `web.answerActions`): its opening quoted as a draft attachment of the
 * next message, as t3code's "Reply to this response" and a chat app's reply do. Nothing is sent: the person writes and
 * sends.
 */
export const replyMenuItem = {
  _tag: 'MenuItem',
  plugin: 'annotations',
  id: 'reply',
  menu: 'message',
  title: 'Reply',
  icon: 'reply',
  group: 'open',
  command: 'page.annotations.add',
  input: { text: '{text}', messageId: '{messageId}' },
} satisfies UiContribution

export const pageCommands = [
  {
    _tag: 'PageCommand',
    plugin: 'annotations',
    id: 'page.annotations.add',
    title: 'Annotate a passage',
    description:
      'Quote a passage of the focused thread with a comment: it waits as a draft attachment of the next message, which gives it to the agent. Runs only when the person asked.',
    input: PageCommands.input(
      Schema.Struct({ text: Schema.NonEmptyString, comment: Schema.optionalKey(Schema.String), messageId: Schema.optionalKey(Schema.String) }),
    ),
    authority: 'human',
    needsThread: true,
    run: {
      _tag: 'Operation',
      operation: 'annotations.add',
      input: { ...thread, text: '{input.text}', comment: '{input.comment}', messageId: '{input.messageId}' },
    },
  },
  {
    _tag: 'PageCommand',
    plugin: 'annotations',
    id: 'page.annotations.edit',
    title: 'Edit an annotation',
    description: 'Change the comment of one draft annotation of the focused thread. Runs only when the person asked.',
    input: PageCommands.input(Schema.Struct({ id: Schema.NonEmptyString, comment: Schema.String })),
    authority: 'human',
    needsThread: true,
    run: { _tag: 'Operation', operation: 'annotations.update', input: { ...thread, id: '{input.id}', comment: '{input.comment}' } },
  },
  {
    _tag: 'PageCommand',
    plugin: 'annotations',
    id: 'page.annotations.remove',
    title: 'Delete annotations',
    description: 'Delete one draft annotation of the focused thread (`id`), or all of them. Runs only when the person asked.',
    input: PageCommands.input(Schema.Struct({ id: Schema.optionalKey(Schema.NonEmptyString) })),
    authority: 'human',
    destructive: true,
    needsThread: true,
    run: { _tag: 'Operation', operation: 'annotations.remove', input: { ...thread, id: '{input.id}', confirm: true } },
    palette: [{ label: 'Delete all annotations', icon: 'trash', keywords: 'annotations quotes clear', input: {}, onQuery: true }],
  },
  {
    _tag: 'PageCommand',
    plugin: 'annotations',
    id: 'page.annotations.list',
    title: 'Show annotations',
    description: 'Open the focused thread’s draft annotations beside it: numbered, with their passages and comments.',
    input: PageCommands.input(Schema.Struct({})),
    authority: 'any',
    readOnly: true,
    needsThread: true,
    run: { _tag: 'OpenPanel', kind: 'annotations', params: thread },
  },
  {
    _tag: 'PageCommand',
    plugin: 'annotations',
    id: 'page.annotations.reveal',
    title: 'Show an annotated passage',
    description: 'Scroll the focused thread to the passage one draft annotation quotes and highlight it for a moment.',
    input: PageCommands.input(Schema.Struct({ id: Schema.NonEmptyString })),
    authority: 'any',
    needsThread: true,
    run: { _tag: 'Operation', operation: 'annotations.reveal', input: { ...thread, id: '{input.id}' } },
  },
  {
    _tag: 'PageCommand',
    plugin: 'annotations',
    id: 'page.annotations.send',
    title: 'Send the annotations',
    description:
      'Send every draft annotation of the focused thread (passages and comments on file lines) as one message: to this thread, another one (`to`: its id) or a new one (`to: "new"`), and start the agent there. Runs only when the person asked.',
    input: PageCommands.input(Schema.Struct({ to: Schema.optionalKey(Schema.NonEmptyString) })),
    authority: 'human',
    needsThread: true,
    run: { _tag: 'Operation', operation: 'annotations.send', input: { ...thread, to: '{input.to}' } },
  },
  {
    _tag: 'PageCommand',
    plugin: 'annotations',
    id: 'page.annotations.discuss',
    title: 'Send the annotations to people',
    description:
      'Turn every draft annotation of the focused thread into a discussion the people sharing it read, on its file line or its message; nothing goes to the agent. Runs only when the person asked.',
    input: PageCommands.input(Schema.Struct({})),
    authority: 'human',
    needsThread: true,
    run: { _tag: 'Operation', operation: 'annotations.discuss', input: thread },
  },
  {
    _tag: 'PageCommand',
    plugin: 'annotations',
    id: 'page.annotations.sent.toggle',
    title: 'Show or hide sent annotations',
    description:
      'Set whether the focused thread shows the annotations you already sent, underlined with a dotted line and opening their quote and answer on a press (`annotations.showSent`, a thread setting). Runs only when the person asked.',
    input: PageCommands.input(
      Schema.Struct({
        show: Schema.Boolean.annotate({ description: 'true shows your sent annotations in the thread; false hides them.' }),
      }),
    ),
    authority: 'human',
    needsThread: true,
    run: {
      _tag: 'Operation',
      operation: 'config.set',
      input: { key: 'annotations.showSent', value: '{input.show}', scope: 'thread', thread: '{threadId}' },
    },
  },
] as const satisfies ReadonlyArray<UiContribution>
