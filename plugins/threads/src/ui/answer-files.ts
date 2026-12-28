import { css } from '@notrecode/design/css'
import { Command, Component, Mount } from '@effect/ui'
import { type Html, HtmlFiles } from '@effect/ui/html'
import { Effect, Match, Queue, Schema, Stream } from 'effect'
import { KernelClient } from '@notrecode/web-plugin/client'
import { loadChunk } from '@notrecode/web-plugin/chunk-load'
import { pagePart } from '@notrecode/web-plugin/page-part'
import { addedFilesNotice, Attachments, PickedFile, Pending, maxPending } from '@notrecode/threads/web/attachments'
import { AnswerFile, AnswerFiles } from '@notrecode/threads/contracts/answer-files'

const io = loadChunk(() => import('@notrecode/threads/web/attachment-io'))
/** Its chunk comes with every load of the page (`bootModules`, vite-config.ts). A static import from here put the tray in the page's entry. */
const AnswerTray = pagePart('AnswerTray', () => import('@notrecode/threads/web/composer-tray-component').then(module => module.AnswerTray))
const Picked = Schema.Array(PickedFile)
export const FileDraft = {
  attachments: AnswerFiles,
  previews: Schema.optionalKey(Schema.Array(Pending)),
  /** The files on their way to the server: a send waits for them. */
  arriving: Schema.optionalKey(Picked),
  /** The files whose upload failed and can be sent again: a send waits until each is retried or removed. */
  failed: Schema.optionalKey(Picked),
  /** The files no retry can bring (too large, a folder, one too many), in words: a send does not wait for them. */
  notice: Schema.optionalKey(Schema.String),
  expanded: Schema.optionalKey(Schema.Int),
}
export const Draft = Schema.Struct({ selected: Schema.Array(Schema.String), custom: Schema.String, ...FileDraft })
export type Draft = typeof Draft.Type
/** Why this answer cannot be sent yet, in words for the card, the message box and `page.composer.send`; `''` when it can. */
const heldBy = (draft: Pick<Draft, 'arriving' | 'failed'> | undefined): string => {
  if (draft?.arriving?.length) return 'Files are still uploading. Send when they are done.'
  return draft?.failed?.length ? 'A file did not upload. Retry it or remove it, then send.' : ''
}
const Result = Schema.Struct({
  stored: Schema.Array(Schema.Struct({ file: PickedFile, attachment: AnswerFile, preview: Pending })),
  failed: Picked,
  notice: Schema.String,
})
export class UploadAnswer extends Command.Service<UploadAnswer>()('questions/UploadAnswer', {
  args: { files: Picked, threadId: Schema.String },
  success: Result,
}) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const client = yield* KernelClient

      return ({ files, threadId }) =>
        Effect.gen(function* () {
          const api = yield* io
          const read = yield* api.readFiles(client, files)
          const notice = addedFilesNotice(read) ?? ''
          return yield* api.uploadAttachments(client, { files: read.items, threadId, correlationId: '' }).pipe(
            Effect.map(attachments => ({
              stored: attachments.flatMap((attachment, at) => {
                const [file, preview] = [read.sources[at], read.items[at]]
                return file === undefined || preview === undefined ? [] : [{ file, attachment, preview }]
              }),
              failed: [],
              notice,
            })),
            Effect.catch(() => Effect.succeed({ stored: [], failed: read.sources, notice })),
          )
        }).pipe(Effect.catch(() => Effect.succeed({ stored: [], failed: files, notice: '' })))
    }),
  )
}
const Action = Schema.Union([
  Schema.TaggedStruct('Pick', {}),
  Schema.TaggedStruct('Add', { files: Picked }),
  Schema.TaggedStruct('Stored', { files: Picked, result: Result }),
  Schema.TaggedStruct('Drop', { file: PickedFile }),
  Schema.TaggedStruct('Remove', { index: Schema.Int }),
  Schema.TaggedStruct('Open', { index: Schema.Int }),
  Schema.TaggedStruct('Dismiss', {}),
])
export type FileAction = typeof Action.Type
export const FileEvent = { id: Schema.String, threadId: Schema.String, action: Action }
type Event = Schema.Struct.Type<typeof FileEvent>
const changeFiles = <M>(draft: Draft, event: Event, send: (event: Event) => M): { draft: Draft; command?: Command.Command<M, UploadAnswer> } => {
  const { action, threadId } = event
  const next = (action: typeof Action.Type) => send({ ...event, action })
  const attachments = draft.attachments ?? []
  const previews = draft.previews ?? []
  return Match.valueTags(action, {
    Pick: () => ({ draft, command: HtmlFiles.pick(({ files }) => next({ _tag: 'Add', files }), { multiple: true }) }),
    Add: action => {
      if (!action.files.length) return { draft }
      const arriving = draft.arriving ?? []
      const files = action.files.slice(0, Math.max(0, maxPending - attachments.length - arriving.length))
      const over = action.files.slice(files.length)
      const added = {
        ...draft,
        arriving: [...arriving, ...files],
        failed: (draft.failed ?? []).filter(file => !action.files.includes(file)),
        notice: over.length ? `Not attached: ${over.map(file => file.name).join(', ')}. An answer takes at most ${String(maxPending)} files.` : '',
      }
      return files.length
        ? { draft: added, command: Command.map(UploadAnswer.make({ files, threadId }), result => next({ _tag: 'Stored', files, result })) }
        : { draft: added }
    },
    // A file removed while it was on its way stays removed, whatever its upload came to.
    Stored: ({ files, result }) => {
      const arriving = draft.arriving ?? []
      const stored = result.stored.filter(each => arriving.includes(each.file))
      return {
        draft: {
          ...draft,
          arriving: arriving.filter(file => !files.includes(file)),
          failed: [...(draft.failed ?? []), ...result.failed.filter(file => arriving.includes(file))],
          notice: [draft.notice ?? '', result.notice].filter(text => text !== '').join(' '),
          attachments: [...attachments, ...stored.map(each => each.attachment)],
          previews: [...previews, ...stored.map(each => each.preview)],
        },
      }
    },
    Drop: action => ({ draft: { ...draft, arriving: (draft.arriving ?? []).filter(file => file !== action.file) } }),
    Dismiss: () => ({ draft: { ...draft, failed: [], notice: '' } }),
    Remove: action => ({
      draft: {
        ...draft,
        expanded: -1,
        notice: '',
        attachments: attachments.filter((_, i) => i !== action.index),
        previews: previews.filter((_, i) => i !== action.index),
      },
    }),
    Open: action => ({ draft: { ...draft, expanded: draft.expanded === action.index ? -1 : action.index } }),
  })
}
/** What an answer's files do to its draft, and why the draft waits for them. */
export class DraftFiles {
  static readonly change = changeFiles
  static readonly heldBy = heldBy
}
/**
 * Files pasted anywhere in an answer. Dropped ones come through the answer's own `dropTarget(fileDrop)`: the page listens for
 * drops at its root and gives each to the innermost target, so the thread panel around the card does not take it as well.
 */
export const fileInput = Mount.makeStream('AnswerFileInput', { args: { id: Schema.optionalKey(Schema.String) } }, (node: HTMLElement) =>
  Stream.callback<ReadonlyArray<File>>(queue =>
    Effect.acquireRelease(
      Effect.sync(() => {
        const take = (event: ClipboardEvent) => {
          const files = Array.from(event.clipboardData?.files ?? [])
          if (!files.length) return
          event.preventDefault()
          event.stopPropagation()
          Queue.offerUnsafe(queue, files)
        }
        node.addEventListener('paste', take, true)
        return () => node.removeEventListener('paste', take, true)
      }),
      release => Effect.sync(release),
    ),
  ),
)
/** The answer takes files itself, as the thread panel around it does for a message. */
export const fileDrop: Html.DropTargetOptions = { accepts: ['Files'], dropEffect: 'copy' }
const fileRows = css.class({ display: 'flex', flexDirection: 'column', minWidth: 0, gap: 1 })
const fileArea = css.class({ display: 'flex', flexDirection: 'column', alignItems: 'flex-start', gap: 2, minWidth: 0 })
export const filesView = <M>(
  h: Html.H<M>,
  draft: Draft,
  send: (action: typeof Action.Type) => M,
  style: string,
  busy: boolean,
  scope: string,
  layout: 'standard' | 'compact' = 'standard',
) => {
  const failed = draft.failed ?? []
  const arriving = draft.arriving ?? []
  const expanded = draft.previews?.[draft.expanded ?? -1]
  const filed = (draft.previews ?? []).length + arriving.length > 0
  return h.div.class(layout === 'compact' ? fileRows : fileArea).children(
    // Always there, so the button after it stays the same element, with its focus, when the first file comes.
    h.div.attr('hidden', filed ? undefined : '').children(
      filed &&
        AnswerTray(h, {
          key: `answer-files:${scope}`,
          props: {
            scope,
            compact: layout === 'compact',
            pending: draft.previews ?? [],
            arriving: arriving.map(file => ({ read: 0, file })),
            draft: draft.custom,
          },
          onEmit: event =>
            send(
              Match.valueTags(event, {
                OpenedPending: ({ index }): FileAction => ({ _tag: 'Open', index }),
                RemovedFile: ({ index }): FileAction => ({ _tag: 'Remove', index }),
                RemovedArriving: ({ file }): FileAction => ({ _tag: 'Drop', file }),
              }),
            ),
        }),
    ),
    expanded !== undefined && h.img.attr('src', expanded.dataUrl).attr('alt', expanded.name).attr('width', '100%'),
    layout === 'standard' &&
      h.button
        .attr('type', 'button')
        .class(style)
        .disabled(busy)
        .on('click', send({ _tag: 'Pick' }))
        .children('Attach files'),
    arriving.length > 0 && h.span.attr('role', 'status').children('Uploading… You can send when it is done.'),
    draft.notice && h.span.attr('role', 'alert').children(draft.notice),
    failed.length > 0 &&
      h.span.attr('role', 'alert').children(
        `Upload failed: ${failed.map(file => file.name).join(', ')}. `,
        h.button
          .attr('type', 'button')
          .class(style)
          .on('click', send({ _tag: 'Add', files: failed }))
          .children('Retry'),
        h.button
          .attr('type', 'button')
          .class(style)
          .on('click', send({ _tag: 'Dismiss' }))
          .children('Remove'),
      ),
  )
}

const smallCopy = Effect.fn('answer-picture read')(function* (uri: string, threadId: string) {
  const client = yield* KernelClient
  const api = yield* io
  return yield* api.loadImage(client, { uri, threadId, size: 'thumbnail' })
})
/** The address of a stored picture's small copy, for a draft whose files were picked before this page loaded; '' when it cannot be read. */
export const ReadPicture = Mount.make('AnswerReadPicture', { args: { uri: Schema.String, threadId: Schema.String } }, (_node: HTMLElement, { uri, threadId }) =>
  smallCopy(uri, threadId).pipe(Effect.orElseSucceed(() => '')),
)
/** A stored picture's small copy, read as the thread reads those of a message; its name stands in until it is there. */
export const StoredPicture = Mount.make(
  'AnswerStoredPicture',
  { args: { uri: Schema.String, threadId: Schema.String } },
  (image: HTMLImageElement, { uri, threadId }) =>
    smallCopy(uri, threadId).pipe(
      Effect.tap(address => Effect.sync(() => (image.src = address))),
      Effect.ignore,
      Effect.as(Component.noop),
    ),
)
const pictures = css.class({ display: 'flex', flexWrap: 'wrap', gap: 1, marginTop: 1 })
const picture = css.class({ maxWidth: '160px', maxHeight: '120px', objectFit: 'contain', color: 'fg-muted', fontSize: 'xs' })

/** The pictures a given answer came with; its other files are named in the answer's words. */
export const answerPictures = <M>(h: Html.H<M>, options: { readonly files: typeof AnswerFiles.Type | undefined; readonly threadId: string }) => {
  const images = (options.files ?? []).filter(file => Attachments.isImage(file.mediaType ?? ''))
  return images.length === 0
    ? []
    : [
        h.div
          .attr('data-answer-pictures', '')
          .class(pictures)
          .children(
            ...images.map(file =>
              h.img
                .key(file.uri)
                .class(picture)
                .attr('alt', file.name ?? 'Attached picture')
                .onMount(StoredPicture({ uri: file.uri, threadId: options.threadId })),
            ),
          ),
      ]
}
