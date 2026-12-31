import { Command, Component, Mount, Subscription, UiSchema } from '@effect/ui'
import { Html } from '@effect/ui/html'
import { css } from '@notrecode/design/css'
import { TextKit } from '@notrecode/runtime-contracts/text'
import { IslandEvents, type IslandModule, IslandParams } from '@notrecode/web-plugin'
import { buttonClasses } from '@notrecode/web-plugin/button-classes'
import { KernelClient } from '@notrecode/web-plugin/client'
import { describeError } from '@notrecode/web-plugin/errors'
import { iconMasks } from '@notrecode/web-plugin/icons'
import { linkNodes } from '@notrecode/web-plugin/link-nodes'
import { type Person, ProfilePictures } from '@notrecode/web-plugin/profile-pictures'
import { Clock, Effect, Match, Queue, Schema, Stream } from 'effect'
import { Comment, commentsAdd, commentsEdit, commentsResolve, commentsWatch, ThreadComments } from '../contracts.ts'

/**
 * Comment, beside a message's Copy (`timeline.message.meta`) and at the end of a tool call's row (`timeline.tool.meta`,
 * shown on hover until it holds a discussion): a speech bubble with the count of open discussions once there are any,
 * and the discussions on that message or call in a popover (a sheet on a phone), laid out as Linear's and Notion's
 * comment cards: the message's words as one quoted line on top (Slack's thread header), each discussion with its
 * replies, Resolve and Reply (Linear), then a one-line field that grows as it is written, with the send arrow inside it
 * (Linear, Figma) and, once, who reads comments. With no discussion the card is the quote and the field: the field's
 * "Add a comment…" is the empty state (Notion). A person who may not comment (`canComment`) reads them and gets no field;
 * with no discussion they get no button at all. A discussion whose anchor changed since reads Outdated (GitHub). Every
 * message and call of a thread follows one shared `comments.watch`. A comment's author edits it in place (Slack's and
 * GitHub's Edit, then an "edited" mark); a person who may write in the thread's composer quotes a comment there as a
 * markdown blockquote (Slack's and GitHub's Quote reply), which sends nothing. A person's byline wears their profile
 * picture once the open card has read it (M31, as the timeline's author line and Linear's comments do); an agent, a
 * person without one, or a read refused or still under way keeps the name alone.
 */

/** What this island's discussions hang on: the slot it is drawn in says which. */
const IslandAnchor = Schema.Literals(['message', 'toolCall'])
type IslandAnchor = typeof IslandAnchor.Type

export const CommentsMessage = UiSchema.TaggedEnum({
  Configured: { threadId: Schema.String, anchorKind: IslandAnchor, anchorId: Schema.String, excerpt: Schema.String },
  Watched: { answer: ThreadComments, now: Schema.Number },
  WatchFailed: { message: Schema.String },
  Toggled: {},
  Closed: {},
  Typed: { value: Schema.String },
  Sent: {},
  Replying: { root: Schema.String },
  CancelledReply: {},
  /** A resolved discussion's one line pressed: its comments open, or fold back to the line. */
  ToggledResolved: { root: Schema.String },
  Resolved: { root: Schema.String, resolved: Schema.Boolean },
  Answered: { cleared: Schema.Boolean },
  Failed: { message: Schema.String },
  /** Edit pressed on a comment the server says the caller wrote: its words open in a field in its place. */
  Editing: { comment: Schema.String },
  EditTyped: { value: Schema.String },
  EditSaved: {},
  EditCancelled: {},
  /** The edit was kept: the field closes, and the watch brings the new words and the edited mark. */
  Edited: {},
  /** Quote pressed: the comment goes into the thread's composer as a blockquote, and the card closes. */
  Quoted: { comment: Schema.String },
  /** The open card's people's profile pictures, by `ProfilePictures.keyOf`: only the ones that have one. */
  Faces: { pictures: Schema.Record(Schema.String, Schema.String) },
})
export type CommentsMessage = typeof CommentsMessage.Type

/**
 * The island's thread and anchor, read once from the slot's params: a tool row names its `callId` (and its `tool`, the
 * quote until a comment keeps its own), a message row its `messageId`.
 */
export class Configure extends Command.Service<Configure>()('comments/Configure', { args: {}, success: CommentsMessage }) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const params = yield* IslandParams
      const callId = params['callId'] ?? ''

      return () =>
        Effect.succeed(
          callId === ''
            ? CommentsMessage.Configured({
                threadId: params['threadId'] ?? '',
                anchorKind: 'message',
                anchorId: params['messageId'] ?? '',
                excerpt: params['excerpt'] ?? '',
              })
            : CommentsMessage.Configured({ threadId: params['threadId'] ?? '', anchorKind: 'toolCall', anchorId: callId, excerpt: params['tool'] ?? '' }),
        )
    }),
  )
}

const Write = Schema.Union([
  Schema.TaggedStruct('Add', {
    anchorKind: IslandAnchor,
    anchorId: Schema.String,
    text: Schema.String,
    replyTo: Schema.NullOr(Schema.String),
  }),
  Schema.TaggedStruct('Resolve', { comment: Schema.String, resolved: Schema.Boolean }),
  Schema.TaggedStruct('Edit', { comment: Schema.String, text: Schema.String }),
])

/** One write through the page's connection: its result comes back through the watch, so success only clears the field. */
export class WriteComment extends Command.Service<WriteComment>()('comments/WriteComment', {
  args: { threadId: Schema.String, write: Write },
  success: CommentsMessage,
}) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const client = yield* KernelClient

      // Each write fails its own way; the island only says why, so the answer and the failure are read as anything.
      const invoke = (threadId: string, write: typeof Write.Type): Effect.Effect<unknown, unknown> =>
        Match.valueTags(write, {
          Add: add =>
            client.invoke(commentsAdd, {
              thread: threadId,
              ...(add.anchorKind === 'toolCall' ? { toolCall: add.anchorId } : { message: add.anchorId }),
              text: add.text,
              ...(add.replyTo === null ? {} : { replyTo: add.replyTo }),
            }),
          Resolve: resolve => client.invoke(commentsResolve, { thread: threadId, comment: resolve.comment, resolved: resolve.resolved }),
          Edit: edit => client.invoke(commentsEdit, { thread: threadId, comment: edit.comment, text: edit.text }),
        })

      return ({ threadId, write }) =>
        invoke(threadId, write).pipe(
          Effect.match({
            onSuccess: () => (write._tag === 'Edit' ? CommentsMessage.Edited() : CommentsMessage.Answered({ cleared: write._tag === 'Add' })),
            onFailure: error => CommentsMessage.Failed({ message: `${describeError(error)}. Try again.` }),
          }),
        )
    }),
  )
}

/**
 * The thread's comments, shared by every message of the page: the client joins identical subscriptions into one and
 * replays what it already sent to a message drawn later (`replay`).
 */
const watched = Stream.unwrap(
  Effect.gen(function* () {
    const client = yield* KernelClient
    const thread = (yield* IslandParams)['threadId'] ?? ''

    if (thread === '') return Stream.empty
    return client
      .stream(commentsWatch, { thread }, { replay: true })
      .pipe(Stream.mapEffect(answer => Effect.map(Clock.currentTimeMillis, now => CommentsMessage.Watched({ answer, now }))))
  }),
).pipe(Stream.catchCause(cause => Stream.make(CommentsMessage.WatchFailed({ message: `The comments could not be read (${String(cause)}).` }))))

const Model = Schema.Struct({
  threadId: Schema.String,
  anchorKind: IslandAnchor,
  /** The message id, or the tool call id. */
  anchorId: Schema.String,
  /** The message's words (a call's tool) as the timeline draws them; a comment's own excerpt (its words when it was made) wins. */
  excerpt: Schema.String,
  /** This message's (or call's) comments, oldest first; `null` until the watch answered: unknown, never "none". */
  comments: Schema.NullOr(Schema.Array(Comment)),
  canComment: Schema.Boolean,
  /** The comments the caller wrote and may still edit, as the server says (`editable`): Edit shows on these only. */
  editable: Schema.Array(Schema.String),
  /** Whether the caller may write in the thread's composer (`canSend`): Quote shows only then. */
  canSend: Schema.Boolean,
  now: Schema.Number,
  open: Schema.Boolean,
  draft: Schema.String,
  /** The discussion the field replies in; null starts a new one. */
  replyTo: Schema.NullOr(Schema.String),
  /** The resolved discussions opened past their one line (GitHub's "Show resolved"). */
  expanded: Schema.Array(Schema.String),
  sending: Schema.Boolean,
  error: Schema.String,
  /** The comment being edited in place, and its words as they are being changed. */
  editing: Schema.NullOr(Schema.String),
  editDraft: Schema.String,
  /**
   * Profile pictures of this card's people, by `ProfilePictures.keyOf`: the last read's answer, kept across a close so a
   * reopen draws them at once, then replaced by the reopen's own read.
   */
  faces: Schema.Record(Schema.String, Schema.String),
})
type Model = typeof Model.Type

/** The page's phone width (`@notrecode/design` preset `phone`): the popover is a sheet there, placed by CSS alone. */
const phoneQuery = '(max-width: 767px)'

/**
 * Places the open popover under its trigger, kept inside the window, flipped above when there is no room below (the
 * annotations card's rule), and follows scroll and resize. On a phone it is a sheet on the foot of what the person sees,
 * above the keyboard. A press outside or Escape closes it; closing gives the focus
 * back to the trigger, so a keyboard user stays on the message.
 */
export const Popover = Mount.makeStream('CommentsPopover', { args: {} }, (element: Element) =>
  Stream.callback<CommentsMessage>(queue =>
    Effect.acquireRelease(
      Effect.sync(() => {
        const trigger = element.previousElementSibling
        const place = () => {
          if (!(element instanceof HTMLElement) || !(trigger instanceof HTMLElement)) return
          if (window.matchMedia(phoneQuery).matches) {
            element.style.removeProperty('left')
            element.style.removeProperty('top')
            // iOS Safari keeps the layout viewport when the keyboard opens (it ignores `interactive-widget`), so a sheet
            // fixed at the window's foot would sit behind the keys: it stands on the visible viewport's foot instead.
            const view = window.visualViewport
            const visibleBottom = view === null ? window.innerHeight : view.offsetTop + view.height
            element.style.bottom = `${String(Math.max(0, Math.round(window.innerHeight - visibleBottom)))}px`
            element.style.maxHeight = `${String(Math.round((view?.height ?? window.innerHeight) * 0.8))}px`
            return
          }
          element.style.removeProperty('bottom')
          element.style.removeProperty('max-height')
          const anchor = trigger.getBoundingClientRect()
          const width = element.offsetWidth
          const height = element.offsetHeight
          // Start-aligned with its trigger, as Slack's and Linear's menus open: the card lies over the message it is about.
          const left = Math.min(Math.max(8, anchor.left), window.innerWidth - width - 8)
          const below = anchor.bottom + 4
          const top = below + height > window.innerHeight - 8 && anchor.top - height - 4 > 8 ? anchor.top - height - 4 : below
          element.style.left = `${String(Math.round(left))}px`
          element.style.top = `${String(Math.round(top))}px`
        }
        const onPointer = (event: PointerEvent) => {
          if (event.target instanceof Node && !element.contains(event.target) && !(trigger?.contains(event.target) ?? false))
            Queue.offerUnsafe(queue, CommentsMessage.Closed())
        }
        const onKey = (event: KeyboardEvent) => {
          if (event.key === 'Escape') Queue.offerUnsafe(queue, CommentsMessage.Closed())
        }
        place()
        // An empty card is for writing, so its field takes the keys (Notion); a card with a discussion is read first, so
        // the dialog takes them and the field shows no focus ring until the person goes to it (Linear).
        const field = element.querySelector('textarea')
        if (element.querySelector('[data-discussion]') === null && field instanceof HTMLTextAreaElement) field.focus({ preventScroll: true })
        else if (element instanceof HTMLElement) element.focus({ preventScroll: true })
        document.addEventListener('pointerdown', onPointer, true)
        document.addEventListener('keydown', onKey)
        window.addEventListener('scroll', place, true)
        window.addEventListener('resize', place)
        window.visualViewport?.addEventListener('resize', place)
        window.visualViewport?.addEventListener('scroll', place)
        return () => {
          document.removeEventListener('pointerdown', onPointer, true)
          document.removeEventListener('keydown', onKey)
          window.removeEventListener('scroll', place, true)
          window.removeEventListener('resize', place)
          window.visualViewport?.removeEventListener('resize', place)
          window.visualViewport?.removeEventListener('scroll', place)
          const focused = document.activeElement
          if (trigger instanceof HTMLElement && (focused === null || focused === document.body || element.contains(focused)))
            trigger.focus({ preventScroll: true })
        }
      }),
      remove => Effect.sync(remove),
    ).pipe(Effect.andThen(Effect.never)),
  ),
)

const styles = {
  wrap: css.class({ position: 'relative', display: 'inline-flex', alignItems: 'center' }),
  // The timeline's own message action (Copy): the same height, padding and quiet ink, so the row reads as one toolbar.
  trigger: css.class({
    display: 'inline-flex',
    alignItems: 'center',
    gap: 0.5,
    minHeight: '28px',
    paddingInline: 0.75,
    border: 0,
    borderRadius: 'sm',
    backgroundColor: 'transparent',
    color: 'fg-subtle',
    font: 'inherit',
    fontVariantNumeric: 'tabular-nums',
    cursor: 'pointer',
    _hover: { backgroundColor: 'bg-hover', color: 'fg' },
    '&[aria-expanded="true"]': { backgroundColor: 'bg-hover', color: 'fg' },
    '&[data-open-count]': { color: 'accent' },
    phone: { minHeight: 'tap', minWidth: 'tap', justifyContent: 'center' },
  }),
  // A tool row's Comment with nothing open waits for the row's hover or focus, as the message row's actions do; a touch
  // screen has no hover, so it stays shown there.
  quiet: css.class({ hoverable: { '[data-part="tool"]:not(:hover):not(:focus-within) &': { opacity: '0' } } }),
  popover: css.class({
    position: 'fixed',
    zIndex: '30',
    boxSizing: 'border-box',
    width: 'min(360px, calc(100vw - 16px))',
    maxHeight: 'min(70vh, 560px)',
    display: 'flex',
    flexDirection: 'column',
    borderWidth: '1px',
    borderStyle: 'solid',
    borderColor: 'border',
    borderRadius: 'lg',
    backgroundColor: 'bg-raised',
    boxShadow: 'popover',
    color: 'fg',
    fontSize: 'sm',
    textAlign: 'left',
    fontVariantNumeric: 'normal',
    outline: 'none',
    animation: 'enter 160ms cubic-bezier(0.23, 1, 0.32, 1)',
    // A sheet on a phone: the window's width at its foot, as the page's other phone sheets, read at the prose size.
    phone: {
      left: 0,
      right: 0,
      bottom: 0,
      top: 'auto',
      width: '100%',
      maxHeight: '80vh',
      borderBottomLeftRadius: 0,
      borderBottomRightRadius: 0,
      fontSize: 'base',
    },
  }),
  head: css.class({
    display: 'flex',
    alignItems: 'center',
    gap: 1,
    paddingBlock: 0.75,
    paddingInlineStart: '12px',
    paddingInlineEnd: '6px',
  }),
  // Slack's thread header, one line: the quote names the message, the timeline above holds the rest of it.
  excerpt: css.class({
    overflow: 'hidden',
    textOverflow: 'ellipsis',
    whiteSpace: 'nowrap',
    flex: '1 1 auto',
    minWidth: 0,
    margin: 0,
    paddingInlineStart: '8px',
    borderInlineStartWidth: '2px',
    borderInlineStartStyle: 'solid',
    borderInlineStartColor: 'border-strong',
    color: 'fg-muted',
    fontSize: 'xs',
    lineHeight: 'tight',
  }),
  close: css.class({ flex: 'none', phone: { width: 'tap', height: 'tap' } }),
  body: css.class({
    flex: '1 1 auto',
    overflowY: 'auto',
    borderTopWidth: '1px',
    borderTopStyle: 'solid',
    borderTopColor: 'border',
  }),
  discussions: css.class({ margin: 0, padding: 0, listStyle: 'none', display: 'flex', flexDirection: 'column' }),
  discussion: css.class({
    display: 'flex',
    flexDirection: 'column',
    gap: 0.75,
    paddingBlock: 1.25,
    paddingInline: 1.5,
    '& + &': { borderTopWidth: '1px', borderTopStyle: 'solid', borderTopColor: 'border' },
    // A resolved discussion stays readable but steps back behind the open ones (GitHub's resolved conversations).
    '&[data-resolved="true"]': { opacity: '0.7' },
  }),
  comment: css.class({ display: 'flex', flexDirection: 'column', gap: 0.25, minWidth: 0 }),
  // Linear's reply rail: a reply hangs off its discussion's line, so it never reads as a second discussion.
  reply: css.class({
    marginInlineStart: '2px',
    paddingInlineStart: '11px',
    borderInlineStartWidth: '1px',
    borderInlineStartStyle: 'solid',
    borderInlineStartColor: 'border',
  }),
  byline: css.class({ display: 'flex', alignItems: 'baseline', gap: 0.75, minWidth: 0 }),
  // The timeline author line's face at the byline's size: round, centred on the name rather than on its baseline.
  face: css.class({
    flex: 'none',
    alignSelf: 'center',
    width: '20px',
    height: '20px',
    borderRadius: 'full',
    backgroundColor: 'bg-muted',
    marginInlineEnd: '-2px',
  }),
  // Edit and Quote at the byline's end, quiet as the discussion's Reply and Resolve.
  commentActions: css.class({ display: 'inline-flex', alignItems: 'center', gap: 0.25, marginInlineStart: 'auto' }),
  editor: css.class({ display: 'flex', flexDirection: 'column', gap: 0.5 }),
  author: css.class({ fontWeight: 'medium', color: 'fg', whiteSpace: 'nowrap', overflow: 'hidden', textOverflow: 'ellipsis' }),
  age: css.class({ color: 'fg-subtle', fontSize: 'xs', whiteSpace: 'nowrap' }),
  text: css.class({ margin: 0, whiteSpace: 'pre-wrap', overflowWrap: 'anywhere', lineHeight: 'normal' }),
  actions: css.class({ display: 'flex', alignItems: 'center', gap: 0.5, flexWrap: 'wrap', marginInlineStart: '-6px' }),
  folded: css.class({ flex: '1 1 0', minWidth: 0, justifyContent: 'flex-start' }),
  foldedText: css.class({ minWidth: 0, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }),
  resolvedLine: css.class({ display: 'inline-flex', alignItems: 'center', gap: 0.5, color: 'fg-subtle', fontSize: 'xs', paddingInlineStart: '6px' }),
  // GitHub's Outdated label: what the discussion quotes is no longer what the anchor holds. A badge with words takes the
  // badge radius, never a pill (DESIGN.md "Radius and elevation"; the control-radius guard).
  outdated: css.class({
    alignSelf: 'flex-start',
    paddingInline: 0.75,
    borderWidth: '1px',
    borderStyle: 'solid',
    borderColor: 'border',
    borderRadius: 'xs',
    color: 'fg-muted',
    fontSize: 'xs',
    lineHeight: 'tight',
  }),
  foot: css.class({
    display: 'flex',
    flexDirection: 'column',
    gap: 0.5,
    paddingInline: 1,
    paddingBottom: 1,
    phone: { $raw: { paddingBottom: 'max(8px, env(safe-area-inset-bottom))' } },
  }),
  replying: css.class({ display: 'flex', alignItems: 'center', gap: 0.5, paddingInline: 0.5, color: 'fg-muted', fontSize: 'xs' }),
  // Linear's comment field: one line that grows with the text up to six, the send arrow inside its end.
  composer: css.class({
    display: 'flex',
    alignItems: 'flex-end',
    gap: 0.5,
    padding: 0.5,
    paddingInlineStart: '8px',
    borderWidth: '1px',
    borderStyle: 'solid',
    borderColor: 'border',
    borderRadius: 'md',
    backgroundColor: 'bg',
    '&:focus-within': { borderColor: 'focus' },
  }),
  field: css.class({
    flex: '1 1 auto',
    minWidth: 0,
    boxSizing: 'border-box',
    maxHeight: '132px',
    margin: 0,
    paddingBlock: 0.75,
    paddingInline: 0,
    border: 0,
    backgroundColor: 'transparent',
    color: 'fg',
    font: 'inherit',
    fontSize: 'sm',
    lineHeight: 'tight',
    resize: 'none',
    outline: 'none',
    $raw: { fieldSizing: 'content' },
    // 16 px keeps iOS from zooming the page when the field takes the keys.
    phone: { fontSize: 'md' },
  }),
  send: css.class({
    flex: 'none',
    '&:not([disabled])': { backgroundColor: 'fg', color: 'bg' },
    _hover: { '&:not([disabled])': { opacity: '0.9' } },
    '&[disabled]': { opacity: '0.4', cursor: 'default' },
  }),
  audience: css.class({ margin: 0, paddingInline: 0.5, color: 'fg-subtle', fontSize: 'xs', lineHeight: 'tight' }),
  error: css.class({ margin: 0, paddingInline: 0.5, color: 'danger-ink', fontSize: 'xs' }),
}

/** Lines the field shows before it scrolls, for a browser without `field-sizing`: the draft's own line breaks. */
const fieldRows = (draft: string) => Math.min(6, Math.max(1, draft.split('\n').length))

const nameOf = (comment: Comment) => comment.author.name ?? comment.author.id

/** An agent is drawn by its name alone, as the timeline draws its replies: no profile picture is read for it. */
const isAgent = (author: Comment['author']) => author.kind === 'agent' || author.id.startsWith('agent:') || author.id.startsWith('run:')

const personOf = (author: Comment['author']): Person => ({ id: author.id, installation: author.installation })

/** Whose profile pictures the open card reads: each person who wrote one of its comments, once, in the order they wrote. */
export const facePeopleOf = (comments: ReadonlyArray<Comment>): ReadonlyArray<Person> => {
  const people = new Map<string, Person>()
  for (const comment of comments) {
    const person = personOf(comment.author)
    if (!isAgent(comment.author) && !people.has(ProfilePictures.keyOf(person))) people.set(ProfilePictures.keyOf(person), person)
  }
  return [...people.values()]
}

/**
 * A comment as the thread's composer takes it (Quote): a markdown blockquote under its author, a blank line after so
 * the person writes below it. Nothing about the comment but its words and author: no ids, no link.
 */
export const quoteOf = (comment: Comment) => {
  const lines = comment.text.trim().split(/\r?\n/u)
  return `> **${nameOf(comment)}** commented:\n${lines.map(line => (line.trim() === '' ? '>' : `> ${line.trimEnd()}`)).join('\n')}\n\n`
}

/** A message's discussions: each first comment with its replies, in the order they started. */
const discussionsOf = (comments: ReadonlyArray<Comment>) =>
  comments.filter(comment => comment.parent === null).map(root => ({ root, replies: comments.filter(comment => comment.parent === root.id) }))

const openCount = (comments: ReadonlyArray<Comment>) => comments.filter(comment => comment.parent === null && comment.resolvedAt === null).length

/** A comment's words being changed in its place: Enter saves (Shift+Enter breaks the line), Cancel keeps them. */
const editorView = (h: Html.H<CommentsMessage>, model: Model, comment: Comment) =>
  h.div.class(styles.editor).children(
    h.div.class(styles.composer).children(
      h.textarea
        .class(styles.field)
        .attr('data-comment-editor', comment.id)
        .attr('rows', String(fieldRows(model.editDraft)))
        .attr('aria-label', 'Edit your comment')
        .value(model.editDraft)
        .on('input', ({ value }) => CommentsMessage.EditTyped({ value }))
        .on(
          'keydown',
          ({ key, shift, composing }) => {
            if (composing) return undefined
            if (key === 'Enter' && !shift) return CommentsMessage.EditSaved()
            return undefined
          },
          { preventDefault: true },
        ),
    ),
    h.div.class(styles.actions).children(
      h.button
        .attr('type', 'button')
        .class(buttonClasses.ghostXs)
        .attr('data-comment-edit-save', comment.id)
        .attr('data-tip', 'Save · Enter')
        .attr('disabled', model.sending || model.editDraft.trim() === '' ? '' : undefined)
        .on('click', CommentsMessage.EditSaved())
        .children('Save'),
      h.button
        .attr('type', 'button')
        .class(buttonClasses.ghostXs)
        .attr('data-comment-edit-cancel', comment.id)
        .on('click', CommentsMessage.EditCancelled())
        .children('Cancel'),
    ),
  )

/** The author's picture before the name, drawn only once it is read: until then, and without one, the byline is the name. */
const faceView = (h: Html.H<CommentsMessage>, url: string | undefined) =>
  url === undefined || url === ''
    ? null
    : h.span
        .class(`${styles.face} ${ProfilePictures.styles.holder}`)
        .attr('aria-hidden', 'true')
        .attr('data-comment-face', '')
        .children(...ProfilePictures.photo(h, url))

const commentView = (h: Html.H<CommentsMessage>, model: Model, comment: Comment, reply: boolean) => {
  const editable = model.editable.includes(comment.id)
  const editing = editable && model.editing === comment.id
  return h.div
    .key(comment.id)
    .class(reply ? `${styles.comment} ${styles.reply}` : styles.comment)
    .attr('data-comment', comment.id)
    .children(
      h.div.class(styles.byline).children(
        faceView(h, isAgent(comment.author) ? undefined : model.faces[ProfilePictures.keyOf(personOf(comment.author))]),
        h.span.class(styles.author).attr('data-comment-author', '').children(nameOf(comment)),
        h.time
          .class(styles.age)
          .attr('datetime', new Date(comment.createdAt).toISOString())
          .children(TextKit.age({ now: model.now, at: comment.createdAt, style: 'detail' })),
        // Slack's and GitHub's mark: the words changed since they were written; when, on hover.
        comment.editedAt !== null &&
          h.span
            .class(styles.age)
            .attr('data-comment-edited', '')
            .attr('data-tip', `Edited ${TextKit.age({ now: model.now, at: comment.editedAt, style: 'detail' })}`)
            .children('edited'),
        (editable || model.canSend) &&
          !editing &&
          h.span.class(styles.commentActions).children(
            editable &&
              h.button
                .attr('type', 'button')
                .class(buttonClasses.ghostXs)
                .attr('data-comment-edit', comment.id)
                .attr('aria-label', 'Edit your comment')
                .on('click', CommentsMessage.Editing({ comment: comment.id }))
                .children('Edit'),
            model.canSend &&
              h.button
                .attr('type', 'button')
                .class(buttonClasses.ghostXs)
                .attr('data-comment-quote', comment.id)
                .attr('aria-label', `Quote ${nameOf(comment)} in the composer`)
                .attr('data-tip', 'Quote in the composer')
                .on('click', CommentsMessage.Quoted({ comment: comment.id }))
                .children('Quote'),
          ),
      ),
      editing
        ? editorView(h, model, comment)
        : h.p
            .class(styles.text)
            .attr('data-comment-text', '')
            .children(...linkNodes(h, comment.text)),
    )
}

const discussionView = (h: Html.H<CommentsMessage>, model: Model, discussion: { readonly root: Comment; readonly replies: ReadonlyArray<Comment> }) => {
  const root = discussion.root
  const resolved = root.resolvedAt !== null
  const resolver = root.resolvedBy === null ? '' : ` by ${root.resolvedBy.name ?? root.resolvedBy.id}`
  // A resolved discussion folds to one line under the open ones (GitHub's resolved conversation), opened on a press.
  const folded = resolved && !model.expanded.includes(root.id)
  return h.li
    .key(root.id)
    .class(styles.discussion)
    .attr('data-discussion', root.id)
    .attr('data-resolved', resolved ? 'true' : 'false')
    .attr('data-anchor-state', root.anchorState)
    .children(
      !folded && root.anchorState === 'gone' && h.span.class(styles.outdated).attr('data-discussion-gone', '').children('Gone'),
      root.anchorState === 'outdated' &&
        h.span
          .class(styles.outdated)
          .attr('data-discussion-outdated', '')
          .attr('data-tip', 'Changed since this was written: the quote above is how it read then')
          .children('Outdated'),
      !folded && commentView(h, model, root, false),
      ...(folded ? [] : discussion.replies.map(reply => commentView(h, model, reply, true))),
      h.div.class(styles.actions).children(
        resolved &&
          h.span
            .class(styles.resolvedLine)
            .attr('data-discussion-resolved', '')
            .children(h.span.class(iconMasks.circleCheck).attr('aria-hidden', 'true'), `Resolved${resolver}`),
        resolved &&
          h.button
            .attr('type', 'button')
            .class(`${buttonClasses.ghostXs} ${styles.folded}`)
            .attr('data-discussion-fold', folded ? 'show' : 'hide')
            .attr('aria-expanded', folded ? 'false' : 'true')
            .on('click', CommentsMessage.ToggledResolved({ root: root.id }))
            .children(h.span.class(styles.foldedText).children(folded ? root.text : 'Hide')),
        model.canComment &&
          !resolved &&
          h.button
            .attr('type', 'button')
            .class(buttonClasses.ghostXs)
            .attr('data-discussion-reply', root.id)
            .on('click', CommentsMessage.Replying({ root: root.id }))
            .children('Reply'),
        model.canComment &&
          h.button
            .attr('type', 'button')
            .class(buttonClasses.ghostXs)
            .attr('data-discussion-resolve', resolved ? 'reopen' : 'resolve')
            .on('click', CommentsMessage.Resolved({ root: root.id, resolved: !resolved }))
            .children(resolved ? 'Reopen' : 'Resolve'),
      ),
    )
}

const popoverView = (h: Html.H<CommentsMessage>, model: Model, comments: ReadonlyArray<Comment>) => {
  const discussions = discussionsOf(comments)
  // Open discussions first, resolved ones after (GitHub folds them under the open conversations).
  const ordered = [...discussions.filter(entry => entry.root.resolvedAt === null), ...discussions.filter(entry => entry.root.resolvedAt !== null)]
  const replyingTo = model.replyTo === null ? undefined : comments.find(comment => comment.id === model.replyTo)
  const excerpt = comments[0]?.anchor.excerpt ?? model.excerpt
  const subject = model.anchorKind === 'toolCall' ? 'this tool call' : 'this message'
  return h.div
    .class(styles.popover)
    .attr('data-comments', 'popover')
    .attr('role', 'dialog')
    .attr('tabindex', '-1')
    .attr('aria-label', `Comments on ${subject}`)
    .onMount(Popover({}))
    .children(
      h.div
        .class(styles.head)
        .children(
          excerpt === '' ? h.p.class(styles.excerpt).children('Comments') : h.p.class(styles.excerpt).attr('data-comments-excerpt', '').children(excerpt),
          h.button
            .attr('type', 'button')
            .class(`${buttonClasses.iconSm} ${styles.close}`)
            .attr('aria-label', 'Close comments')
            .attr('data-comments', 'close')
            .on('click', CommentsMessage.Closed())
            .children(h.span.class(iconMasks.close).attr('aria-hidden', 'true')),
        ),
      ordered.length !== 0 &&
        h.div.class(styles.body).children(
          h.ol
            .class(styles.discussions)
            .attr('aria-label', 'Discussions')
            .children(...ordered.map(entry => discussionView(h, model, entry))),
        ),
      model.canComment
        ? h.div.class(styles.foot).children(
            replyingTo !== undefined &&
              h.div
                .class(styles.replying)
                .attr('data-comments', 'replying')
                .children(
                  `Replying to ${nameOf(replyingTo)}`,
                  h.button
                    .attr('type', 'button')
                    .class(buttonClasses.ghostXs)
                    .attr('aria-label', 'Start a new discussion instead')
                    .on('click', CommentsMessage.CancelledReply())
                    .children('×'),
                ),
            h.div.class(styles.composer).children(
              h.textarea
                .class(styles.field)
                .attr('data-comments', 'field')
                .attr('rows', String(fieldRows(model.draft)))
                .attr('aria-label', replyingTo === undefined ? `Comment on ${subject}` : `Reply to ${nameOf(replyingTo)}`)
                .attr('placeholder', replyingTo === undefined ? 'Add a comment…' : `Reply to ${nameOf(replyingTo)}…`)
                .value(model.draft)
                .on('input', ({ value }) => CommentsMessage.Typed({ value }))
                .on(
                  'keydown',
                  ({ key, shift, composing }) => {
                    if (composing) return undefined
                    if (key === 'Enter' && !shift) return CommentsMessage.Sent()
                    return undefined
                  },
                  { preventDefault: true },
                ),
              h.button
                .attr('type', 'button')
                .class(`${buttonClasses.iconSm} ${styles.send}`)
                .attr('data-comments', 'send')
                .attr('aria-label', replyingTo === undefined ? 'Send comment' : 'Send reply')
                .attr('data-tip', 'Send · Enter')
                .attr('disabled', model.sending || model.draft.trim() === '' ? '' : undefined)
                .on('click', CommentsMessage.Sent())
                .children(h.span.class(iconMasks.send).attr('aria-hidden', 'true')),
            ),
            model.error === ''
              ? h.p.class(styles.audience).attr('data-comments', 'audience').children('Only people see comments, not the agent')
              : h.p.class(styles.error).attr('role', 'alert').children(model.error),
          )
        : model.error === ''
          ? null
          : h.div.class(styles.foot).children(h.p.class(styles.error).attr('role', 'alert').children(model.error)),
    )
}

/** The island's state machine, without its services: what a scene test drives. */
export const commentsComponent = Html.component({ name: 'MessageComments', model: Model, message: CommentsMessage, events: IslandEvents }).make({
  init: $ =>
    $.set({
      threadId: '',
      anchorKind: 'message',
      anchorId: '',
      excerpt: '',
      comments: null,
      canComment: false,
      editable: [],
      canSend: false,
      now: 0,
      open: false,
      draft: '',
      replyTo: null,
      expanded: [],
      sending: false,
      error: '',
      editing: null,
      editDraft: '',
      faces: {},
    }).run(Configure.make()),
  subscriptions: ({ model }) => {
    // Faces are read only while the card is open: a page of closed Comment buttons asks for no profile.
    const people = model.open && model.comments !== null ? facePeopleOf(model.comments) : []
    return [Subscription.make('comments', watched), people.length !== 0 && ProfilePictures.watch(people, pictures => CommentsMessage.Faces({ pictures }))]
  },
  update: {
    Configured: ($, { threadId, anchorKind, anchorId, excerpt }) => $.evolve({ threadId, anchorKind, anchorId, excerpt }),
    Watched: ($, { answer, now }) => {
      const comments = answer.comments.filter(comment => comment.anchor.kind === $.model.anchorKind && comment.anchor.id === $.model.anchorId)
      const replyTo =
        $.model.replyTo !== null && comments.some(comment => comment.id === $.model.replyTo && comment.resolvedAt === null) ? $.model.replyTo : null
      // An edit stays open only on a comment still shown and still the caller's.
      const editing =
        $.model.editing !== null && answer.editable.includes($.model.editing) && comments.some(comment => comment.id === $.model.editing)
          ? $.model.editing
          : null
      return $.evolve({ comments, canComment: answer.canComment, editable: answer.editable, canSend: answer.canSend, now, replyTo, editing })
    },
    WatchFailed: ($, { message }) => $.evolve({ error: message }),
    Toggled: $ => $.evolve({ open: !$.model.open, error: '' }),
    Closed: $ => $.evolve({ open: false, replyTo: null, error: '', editing: null, editDraft: '' }),
    Typed: ($, { value }) => $.evolve({ draft: value }),
    Sent: $ => {
      const text = $.model.draft.trim()
      if (text === '' || $.model.sending) return $.evolve({})
      return $.evolve({ sending: true, error: '' }).run(
        WriteComment.make({
          threadId: $.model.threadId,
          write: { _tag: 'Add', anchorKind: $.model.anchorKind, anchorId: $.model.anchorId, text, replyTo: $.model.replyTo },
        }),
      )
    },
    Replying: ($, { root }) => $.evolve({ replyTo: root }),
    CancelledReply: $ => $.evolve({ replyTo: null }),
    ToggledResolved: ($, { root }) =>
      $.evolve({ expanded: $.model.expanded.includes(root) ? $.model.expanded.filter(id => id !== root) : [...$.model.expanded, root] }),
    Resolved: ($, { root, resolved }) => $.run(WriteComment.make({ threadId: $.model.threadId, write: { _tag: 'Resolve', comment: root, resolved } })),
    Answered: ($, { cleared }) => (cleared ? $.evolve({ sending: false, draft: '', replyTo: null, error: '' }) : $.evolve({ error: '' })),
    Failed: ($, { message }) => $.evolve({ sending: false, error: message }),
    Editing: ($, { comment }) => {
      const named = $.model.comments?.find(entry => entry.id === comment)
      if (named === undefined || !$.model.editable.includes(comment)) return $.evolve({})
      return $.evolve({ editing: comment, editDraft: named.text, error: '' })
    },
    EditTyped: ($, { value }) => $.evolve({ editDraft: value }),
    EditCancelled: $ => $.evolve({ editing: null, editDraft: '', error: '' }),
    EditSaved: $ => {
      const comment = $.model.editing
      const text = $.model.editDraft.trim()
      if (comment === null || text === '' || $.model.sending) return $.evolve({})
      // The same words are no edit: the field closes and nothing is written, so the comment never reads edited for it.
      if (text === $.model.comments?.find(entry => entry.id === comment)?.text) return $.evolve({ editing: null, editDraft: '' })
      return $.evolve({ sending: true, error: '' }).run(WriteComment.make({ threadId: $.model.threadId, write: { _tag: 'Edit', comment, text } }))
    },
    Edited: $ => $.evolve({ sending: false, editing: null, editDraft: '', error: '' }),
    // Each read is the whole answer for the card's people: a picture removed since the last one goes.
    Faces: ($, { pictures }) => $.evolve({ faces: pictures }),
    Quoted: ($, { comment }) => {
      const named = $.model.comments?.find(entry => entry.id === comment)
      if (named === undefined || !$.model.canSend) return $.evolve({})
      // The card closes so the composer, where the quote now stands, is in view; nothing is sent. The box is this
      // thread's (`thread`), never the focused tab's: a Quote pressed in a tab beside it must not cross threads.
      return $.evolve({ open: false, replyTo: null, error: '', editing: null, editDraft: '' }).emit(
        IslandEvents.RunCommand({ command: 'composer.type', input: { text: quoteOf(named), append: true, paragraph: true, thread: $.model.threadId } }),
      )
    },
  },
  view: (h, model) => {
    const comments = model.comments
    // Unknown, or nothing to read and nothing this person may write: no button, the row keeps no empty slot.
    if (comments === null || (comments.length === 0 && !model.canComment)) return h.span.attr('data-comments', 'none').attr('hidden', '')
    const open = openCount(comments)
    const label = open === 0 ? (comments.length === 0 ? 'Comment' : 'Comments, all resolved') : open === 1 ? '1 open comment' : `${String(open)} open comments`
    const trigger = h.button
      .attr('type', 'button')
      .class(model.anchorKind === 'toolCall' && open === 0 && !model.open ? `${styles.trigger} ${styles.quiet}` : styles.trigger)
      .attr('data-comments', 'open')
      .attr('aria-label', label)
      .attr('data-tip', open === 0 ? 'Comment' : label)
      .attr('aria-haspopup', 'dialog')
      .attr('aria-expanded', model.open ? 'true' : 'false')
      .attr('data-open-count', open === 0 ? undefined : String(open))
      .on('click', CommentsMessage.Toggled())
      .children(h.span.class(iconMasks.chat).attr('aria-hidden', 'true'), open === 0 ? '' : String(open))
    // A message with open discussions keeps its actions in view (`data-meta-pinned`), as a reply count stays visible.
    return h.span
      .class(styles.wrap)
      .attr('data-meta-pinned', open === 0 ? undefined : '')
      .children(trigger, model.open && popoverView(h, model, comments))
  },
})

/** The island the page loads: each message and tool row reads its own params (`local`). */
export default {
  component: commentsComponent.pipe(Component.provide([Configure.layer, WriteComment.layer], { local: true })),
  events: IslandEvents,
} satisfies IslandModule
