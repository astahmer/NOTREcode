import { Component, Mount, Subscription, UiSchema } from '@effect/ui'
import { Html } from '@effect/ui/html'
import { Effect, Schema, Stream } from 'effect'
import { css } from '@notrecode/design/css'
import { classes } from '@notrecode/web-plugin/design'
import { iconMasks } from '@notrecode/web-plugin/icons'
import { textShimmer, textShimmerInk } from '@notrecode/web-plugin/text-shimmer'
import { Arriving, Attachments, PickedFile, Pending } from '@notrecode/threads/web/attachments'
import { ComposerFacts, composerChannels } from '@notrecode/threads/web/composer-facts'
import { ImageDraft } from '@notrecode/threads/web/image-draft'

/**
 * The composer's files as DSH's attachment gallery (`@dshfiles/attachment-gallery`, MIT: `ComposerAttachments` and its
 * CSS): a 64 px square preview of each image, a quiet hairline edge, the × over it on hover or focus, a press opening the
 * image at full size; a file with nothing to preview keeps DSH's file card, its name over its size. The rail is the core
 * item (`core:files`) of the composer card's attachment stack and takes a line of its own under a plugin's chip.
 */

const TrayProps = Schema.Struct({
  /** The layout's panel id: the channel the thread view publishes this tab's facts on. */
  panel: Schema.String,
})

export const ComposerTrayMessage = UiSchema.TaggedEnum({
  Received: { facts: ComposerFacts },
  RemovedFile: { index: Schema.Number },
  /** A file still being read is taken out: it has no index among the pending ones yet. */
  RemovedArriving: { file: PickedFile },
  OpenedPending: { index: Schema.Number },
})

export const ComposerTrayEvents = UiSchema.TaggedEnum({
  RemovedFile: { index: Schema.Number },
  /** A file still being read is taken out: it has no index among the pending ones yet. */
  RemovedArriving: { file: PickedFile },
  /** A pending image's tile: the gallery opens on it (`pending:<index>`). */
  OpenedPending: { index: Schema.Number },
})

const tapArea = { content: '""', position: 'absolute', left: '50%', top: '50%', width: '44px', height: '44px', transform: 'translate(-50%, -50%)' } as const

const styles = {
  // The rail takes the row's full width so it sits under the plugin chips that lead it (DSH's stack). DSH pulls the
  // thumbnails back toward the draft text by 6 px; notrecode's editor inset is 12, so -8 lands at DSH's 4 px rhythm.
  // Its top leaves room for the 9 px an image's × rises above the image, so the × never reaches the chips above.
  // The compact list: pictures stand side by side, and a file without one takes a line of its own.
  rows: css.class({ display: 'flex', flexWrap: 'wrap', columnGap: 1.25, rowGap: 0.5, margin: 0, padding: 0, listStyle: 'none' }),
  row: css.class({ display: 'flex', alignItems: 'center', flexBasis: '100%', gap: 1, minWidth: 0 }),
  rowBody: css.class({ display: 'flex', alignItems: 'baseline', gap: 1, minWidth: 0 }),
  rowSize: css.class({ flexShrink: 0 }),
  tray: css.class({ flexBasis: '100%', minWidth: 0, paddingTop: 1.5, marginBottom: '-1' }),
  // DSH's rail: 64 px items, 10 px apart, wrapping instead of scrolling, so every image stays visible and Tab reaches it.
  list: css.class({ display: 'flex', flexWrap: 'wrap', gap: 1.25, margin: 0, padding: 0, paddingBottom: 0.5, listStyle: 'none' }),
  // DSH's FileCard for a file with no preview: 240 px, the name over its size, its × at the end.
  card: css.class({
    display: 'flex',
    alignItems: 'center',
    flex: 'none',
    gap: 1.25,
    boxSizing: 'border-box',
    width: '240px',
    maxWidth: '100%',
    height: '64px',
    paddingInlineStart: '11px',
    paddingInlineEnd: '8px',
    borderWidth: '0.5px',
    borderStyle: 'solid',
    borderColor: 'border',
    borderRadius: 'lg',
    backgroundColor: 'bg-raised',
  }),
  preview: css.class({
    display: 'grid',
    placeItems: 'center',
    flex: 'none',
    width: '40px',
    height: '40px',
    padding: 0,
    overflow: 'hidden',
    borderRadius: 'md',
    backgroundColor: 'bg-muted',
    color: 'fg-muted',
  }),
  // DSH's image item: the 64 px square and the × that sits over its top-right corner.
  imageItem: css.class({
    position: 'relative',
    flex: 'none',
    width: '64px',
    height: '64px',
    _hover: { '& > [data-part="tray-remove"], & > [data-part="image-number"]': { opacity: 1 } },
    '&:focus-within > [data-part="image-number"]': { opacity: 1 },
  }),
  /** The number its `@Image` token names, as the gallery's strip prints it: shown under the pointer or the focus. */
  imageNumber: css.class({
    position: 'absolute',
    left: '3px',
    bottom: '3px',
    minWidth: '16px',
    paddingInline: 0.5,
    borderRadius: 'sm',
    backgroundColor: 'bg-inverse',
    color: 'fg-inverse',
    fontSize: '2xs',
    lineHeight: 'tight',
    textAlign: 'center',
    fontVariantNumeric: 'tabular-nums',
    pointerEvents: 'none',
    opacity: 0,
    transition: 'opacity 120ms ease-out',
    touch: { opacity: 1 },
  }),
  // DSH's thumbnail: a 64 px square, a half-pixel quiet edge, the control radius and the zoom cursor.
  thumbnail: css.class({
    display: 'block',
    width: '64px',
    height: '64px',
    padding: 0,
    overflow: 'hidden',
    borderWidth: '0.5px',
    borderStyle: 'solid',
    borderColor: 'border',
    borderRadius: 'md',
    backgroundColor: 'bg-hover',
    cursor: 'zoom-in',
    _focusVisible: { outlineOffset: '2px' },
  }),
  image: css.class({ display: 'block', width: '100%', height: '100%', objectFit: 'cover' }),
  /** A picture still being read: pale and without its colours, so it never passes for a ready one; its state is written across its foot. */
  imageReading: css.class({ opacity: 0.6, filter: 'grayscale(1)' }),
  imageState: css.class({
    position: 'absolute',
    insetInline: '1px',
    bottom: '1px',
    paddingBlockStart: '3px',
    paddingBlockEnd: '3px',
    borderBottomLeftRadius: 'sm',
    borderBottomRightRadius: 'sm',
    backgroundColor: 'bg-raised',
    fontSize: '2xs',
    lineHeight: 'tight',
    textAlign: 'center',
    pointerEvents: 'none',
  }),
  // DSH's ×: an 18 px disc sitting on the item's top-right corner edge, so the preview's own corner stays visible,
  // revealed on hover or focus, always on a touch screen. Light rather than DSH's ink disc: the reference shows no ×
  // at rest, and a white badge keeps the 64 px preview the loudest thing.
  imageRemove: css.class({
    position: 'absolute',
    top: '-9px',
    right: '-9px',
    zIndex: 1,
    display: 'grid',
    placeItems: 'center',
    width: '18px',
    height: '18px',
    padding: 0,
    borderWidth: '0.5px',
    borderStyle: 'solid',
    borderColor: 'border-strong',
    borderRadius: 'round',
    backgroundColor: 'bg-raised',
    boxShadow: 'raised',
    color: 'fg-muted',
    font: 'inherit',
    fontSize: 'base',
    lineHeight: 'none',
    cursor: 'pointer',
    opacity: 0,
    _focusVisible: { opacity: 1 },
    // A touch screen's 44 px tap area centred on the 18 px disc, invisible and never changing the disc's look. A pointer
    // presses the disc itself: the area reached over the annotation chip above (owner 2026-12-19).
    touch: { opacity: 1, '&::after': tapArea },
    phone: { opacity: 1, '&::after': tapArea },
  }),
  body: css.class({ display: 'flex', flexDirection: 'column', flex: '1 1 0px', minWidth: 0, lineHeight: 'tight' }),
  name: css.class({ overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap', color: 'fg', fontSize: 'md' }),
  meta: css.class({
    overflow: 'hidden',
    textOverflow: 'ellipsis',
    whiteSpace: 'nowrap',
    color: 'fg-muted',
    fontSize: 'xs',
    fontVariantNumeric: 'tabular-nums',
  }),
  remove: css.class({
    display: 'grid',
    placeItems: 'center',
    flex: 'none',
    width: '28px',
    height: '28px',
    padding: 0,
    border: 0,
    borderRadius: 'sm',
    backgroundColor: 'transparent',
    color: 'fg-muted',
    font: 'inherit',
    fontSize: 'base',
    cursor: 'pointer',
    _hover: { backgroundColor: 'bg-muted', color: 'fg' },
    touch: { width: '44px', height: '44px' },
    phone: { width: '44px', height: '44px' },
  }),
}

/**
 * Draws a picture from the file itself while its bytes are read: nothing is encoded and no server is asked, so it shows
 * with the paste. The read's data URL takes the same element over, and the file's address is given back then.
 */
export const DrawFile = Mount.make('ComposerTrayDrawFile', { args: { file: PickedFile } }, (image: HTMLImageElement, { file }) =>
  Effect.acquireRelease(
    Effect.sync(() => {
      const address = URL.createObjectURL(file)
      image.src = address
      return address
    }),
    address => Effect.sync(() => URL.revokeObjectURL(address)),
  ).pipe(Effect.as(Component.noop)),
)

/**
 * The files still being read, as the pending ones they become: a picture has the name its read gives it, so its tile
 * keeps its element, its number and its place when the bytes land.
 */
const arrivingFiles = (facts: Pick<ComposerFacts, 'arriving' | 'draft' | 'pending'>): ReadonlyArray<{ readonly entry: Arriving; readonly file: Pending }> => {
  const items = facts.arriving.map(({ file }) => ({
    name: file.name === '' ? 'pasted' : file.name,
    mediaType: file.type === '' ? 'application/octet-stream' : file.type,
    size: file.size,
    dataUrl: '',
  }))
  const named = ImageDraft.add({ draft: facts.draft, pending: facts.pending, items }).pending.slice(facts.pending.length)
  return facts.arriving.flatMap((entry, at) => {
    const file = named[at]
    return file === undefined ? [] : [{ entry, file }]
  })
}

const TrayModel = Schema.Struct({ facts: ComposerFacts })

const TrayDef = Html.component({ name: 'ComposerTray', props: TrayProps, model: TrayModel, message: ComposerTrayMessage, events: ComposerTrayEvents })

export const ComposerTray = TrayDef.make({
  init: $ => $.set({ facts: composerChannels.of($.props.panel).current() }),
  subscriptions: $ => [
    Subscription.make('facts', composerChannels.of($.props.panel).changes.pipe(Stream.map(facts => ComposerTrayMessage.Received({ facts })))),
  ],
  update: {
    Received: ($, { facts }) => $.evolve({ facts }),
    RemovedFile: ($, { index }) => $.emit(ComposerTrayEvents.RemovedFile({ index })),
    RemovedArriving: ($, { file }) => $.emit(ComposerTrayEvents.RemovedArriving({ file })),
    OpenedPending: ($, { index }) => $.emit(ComposerTrayEvents.OpenedPending({ index })),
  },
  view: (h, model) => {
    const facts = model.facts
    return attachmentTray(h, facts, event => event)
  },
})

const AnswerTrayProps = Schema.Struct({
  compact: Schema.optionalKey(Schema.Boolean),
  scope: Schema.String,
  pending: Schema.Array(Pending),
  arriving: Schema.Array(Arriving),
  draft: Schema.String,
})

const AnswerTrayDef = Html.component({
  name: 'AnswerTray',
  props: AnswerTrayProps,
  model: Schema.Null,
  message: ComposerTrayEvents,
  events: ComposerTrayEvents,
})

/** The same tray over the files of an answer (`answer-files.ts`), which hands them over instead of a panel's channel. */
export const AnswerTray = AnswerTrayDef.make({
  init: () => null,
  update: {
    RemovedFile: ($, { index }) => $.emit(ComposerTrayEvents.RemovedFile({ index })),
    RemovedArriving: ($, { file }) => $.emit(ComposerTrayEvents.RemovedArriving({ file })),
    OpenedPending: ($, { index }) => $.emit(ComposerTrayEvents.OpenedPending({ index })),
  },
  view: h => attachmentTray(h, h.props, event => event),
})

const attachmentTray = <M>(h: Html.H<M>, facts: typeof AnswerTrayProps.Type, send: (event: typeof ComposerTrayEvents.Type) => M) => {
  const id = (base: string) => (facts.scope === '' ? base : `${base}--${facts.scope}`)
  const card = (file: Pending, index: number, arriving?: Arriving) => {
    // The image a file holds keeps the number its `@Image` token names, so a chip and its token always agree.
    const number =
      file.imageRef === undefined
        ? Attachments.isImage(file.mediaType)
          ? facts.pending.slice(0, index + 1).filter(each => Attachments.isImage(each.mediaType)).length
          : 0
        : Number(file.imageRef.slice('@Image'.length))
    const size = Attachments.sizeLabel(file.size)
    const remove = (style: string) =>
      h.button
        .attr('type', 'button')
        .class(style)
        .attr('data-part', 'tray-remove')
        .attr('aria-label', `Remove ${file.name}`)
        .on('click', send(arriving === undefined ? ComposerTrayEvents.RemovedFile({ index }) : ComposerTrayEvents.RemovedArriving({ file: arriving.file })))
        .children(h.span.attr('aria-hidden', 'true').children('×'))
    /** Each file says itself that it is not ready: one line for the whole box left the others looking ready. */
    const preparing = (words: string, sweep = textShimmer) => h.span.class(sweep).attr('data-shimmer', '').attr('data-part', 'file-state').children(words)
    if (number > 0) {
      const named = Attachments.shownName(file.name)
      return h.li
        .key(file.imageRef ?? `${index}:${file.name}`)
        .class(styles.imageItem)
        .attr('data-part', 'pending-file')
        .attr('aria-busy', arriving === undefined ? undefined : 'true')
        .attr('data-tip', [`Image ${String(number)}`, named, size].filter(part => part !== '').join(' · '))
        .attr('data-image-number', String(number))
        .children(
          h.button
            .attr('type', 'button')
            .class(styles.thumbnail)
            .attr('aria-label', named === '' ? `Open Image ${number}` : `Open Image ${number}, ${named}`)
            .attr('disabled', arriving === undefined ? undefined : '')
            .on('click', send(ComposerTrayEvents.OpenedPending({ index })))
            .children(
              arriving === undefined
                ? h.img.class(styles.image).attr('src', file.dataUrl).attr('alt', '')
                : h.img
                    .class(classes(styles.image, styles.imageReading))
                    .attr('alt', '')
                    .onMount(DrawFile({ file: arriving.file })),
            ),
          arriving === undefined
            ? h.span.class(styles.imageNumber).attr('data-part', 'image-number').attr('aria-hidden', 'true').children(String(number))
            : h.span.class(styles.imageState).children(preparing('Preparing', textShimmerInk)),
          remove(styles.imageRemove),
        )
    }
    return h.li
      .key(`${index}:${file.name}`)
      .class(facts.compact ? styles.row : styles.card)
      .attr('data-part', 'pending-file')
      .attr('aria-busy', arriving === undefined ? undefined : 'true')
      .attr('data-tip', `${file.name} · ${size}`)
      .children(
        facts.compact
          ? h.span.class(iconMasks.file).attr('aria-hidden', 'true')
          : h.span.class(styles.preview).attr('aria-hidden', 'true').children(h.span.class(iconMasks.file)),
        h.span.class(facts.compact ? styles.rowBody : styles.body).children(
          h.span.class(styles.name).attr('data-part', 'file-name').children(Attachments.fileLabel(file.name)),
          h.span
            .class(facts.compact ? classes(styles.meta, styles.rowSize) : styles.meta)
            .attr('data-part', 'file-meta')
            .children(arriving === undefined ? Attachments.fileMeta(file.name, size) : [preparing('Preparing…'), ` · ${size}`]),
        ),
        remove(styles.remove),
      )
  }
  const arriving = arrivingFiles(facts)
  if (facts.pending.length + arriving.length === 0) return h.div.attr('id', id('attachment-tray')).attr('hidden', '')
  return h.div
    .attr('id', id('attachment-tray'))
    .class(facts.compact ? '' : styles.tray)
    .children(
      h.ul
        .class(facts.compact ? styles.rows : styles.list)
        .attr('aria-label', 'Attachments')
        .children(
          ...facts.pending.map((file, index) => card(file, index)),
          ...arriving.map(({ entry, file }, at) => card(file, facts.pending.length + at, entry)),
        ),
    )
}
