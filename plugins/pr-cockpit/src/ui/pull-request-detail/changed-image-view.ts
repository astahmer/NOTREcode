import { Mount } from '@effect/ui'
import { Html } from '@effect/ui/html'
import { buttonClasses } from '@notrecode/web-plugin/button-classes'
import { phoneTargets } from '@notrecode/web-plugin/design'
import { Schema } from 'effect'
import type { PullRequestFile } from '../../domain/pull-request-files.ts'
import { PullRequestImageMediaType } from '../../domain/pull-request-image.ts'
import type { ShownDiff } from '../../domain/shown-diff.ts'
import type { PullRequestTarget } from '../../domain/pull-request-target.ts'
import { drawImageBytes } from '../components/draw-pull-request-image.ts'
import { css } from '@notrecode/design/css'
import type { ReviewH } from '../pull-request-review/review-context.ts'
import { ChangedImageMessage } from './changed-image-message.ts'
import { CHANGED_IMAGE_DECODE_SENTENCE, changedImageUnavailableSentence, formatByteSize, imageSizeLabel } from './changed-images-state.ts'
import type { ChangedImageEntry, DrawnChangedImage } from './changed-images-state.ts'
import { gotChangedImageMessage } from './pull-request-detail-panel-message.ts'

const styles = {
  area: css.class({
    display: 'flex',
    flexDirection: 'column',
    gap: 1,
    minWidth: 0,
    paddingBlock: 1,
    paddingInline: 1,
    '&:focus-visible': { outlineWidth: '2px', outlineStyle: 'solid', outlineColor: 'focus', outlineOffset: '-2px' },
  }),
  frames: css.class({
    display: 'grid',
    gridTemplateColumns: 'repeat(2, minmax(0, 1fr))',
    gap: 1.5,
    alignItems: 'start',
    minWidth: 0,
    paneCompact: { gridTemplateColumns: 'minmax(0, 1fr)' },
  }),
  framesSingle: css.class({
    display: 'grid',
    gridTemplateColumns: 'minmax(0, 1fr)',
    gap: 1.5,
    alignItems: 'start',
    minWidth: 0,
  }),
  frame: css.class({ display: 'flex', flexDirection: 'column', gap: 0.75, minWidth: 0 }),
  label: css.class({ margin: 0, color: 'fg-muted', fontSize: 'xs', fontWeight: 'medium' }),
  canvas: css.class({
    display: 'flex',
    alignItems: 'center',
    justifyContent: 'center',
    minWidth: 0,
    padding: 1,
    borderWidth: '1px',
    borderStyle: 'solid',
    borderColor: 'border',
    borderRadius: 'md',
    backgroundColor: 'bg',
    backgroundImage: 'repeating-conic-gradient(var(--notre-color-bg-muted) 0% 25%, var(--notre-color-bg) 0% 50%)',
    backgroundSize: '16px 16px',
  }),
  image: css.class({ display: 'block', maxWidth: '100%' }),
  fallback: css.class({ color: 'fg-muted', fontSize: 'sm', overflowWrap: 'anywhere' }),
  meta: css.class({ margin: 0, color: 'fg-muted', fontSize: 'xs', fontVariantNumeric: 'tabular-nums' }),
  loading: css.class({
    display: 'flex',
    alignItems: 'center',
    alignSelf: 'flex-start',
    minHeight: '28px',
    color: 'fg-muted',
    fontSize: 'sm',
    phone: { minHeight: '44px' },
  }),
  problem: css.class({ margin: 0, color: 'danger-ink', fontSize: 'sm', overflowWrap: 'anywhere' }),
  actions: css.class({ display: 'flex', alignItems: 'center', gap: 1 }),
}

const DrawChangedImageArgs = { mediaType: PullRequestImageMediaType, bytes: Schema.Uint8ArrayFromBase64 }
type DrawChangedImageArgs = Schema.Struct.Type<typeof DrawChangedImageArgs>

export const DrawChangedImage = Mount.make('DrawChangedImage', { args: DrawChangedImageArgs }, (_place: HTMLElement, image: DrawChangedImageArgs) =>
  drawImageBytes(image),
)

export const ChangedImageAreaRef = Html.ref('ChangedImageArea', 'div')

const requestFieldsOf = (
  file: Pick<PullRequestFile, 'path' | 'previousPath' | 'status'>,
  shownDiff: ShownDiff,
  pullRequest: PullRequestTarget,
  diffKey: string,
) => ({
  pullRequest,
  shownDiff,
  path: file.path,
  previousPath: file.previousPath,
  status: file.status,
  diffKey,
})

const SideFrame = (
  h: ReviewH,
  options: {
    readonly side: 'before' | 'after'
    readonly label: string
    readonly file: Pick<PullRequestFile, 'path'>
    readonly diffKey: string
    readonly sideValue: Extract<NonNullable<ChangedImageEntry>, { readonly _tag: 'Loaded' }>['before']
    readonly drawn: DrawnChangedImage | null | undefined
  },
) => {
  const { side, label, file, diffKey, sideValue, drawn } = options
  const alt = `${file.path}, ${side}`
  if (sideValue._tag === 'Unavailable') {
    return h.div
      .class(styles.frame)
      .attr('data-changed-image-frame', side)
      .children(
        h.p.class(styles.label).children(label),
        h.div
          .class(styles.canvas)
          .attr('data-changed-image-canvas', side)
          .children(h.p.class(styles.problem).attr('data-changed-image-error', side).children(changedImageUnavailableSentence(sideValue.reason))),
      )
  }
  if (sideValue._tag !== 'Image') {
    return null
  }
  if (drawn === null) {
    return h.div
      .class(styles.frame)
      .attr('data-changed-image-frame', side)
      .children(
        h.p.class(styles.label).children(label),
        h.div
          .class(styles.canvas)
          .attr('data-changed-image-canvas', side)
          .children(h.p.class(styles.problem).attr('data-changed-image-error', side).children(CHANGED_IMAGE_DECODE_SENTENCE)),
      )
  }
  const shown =
    drawn === undefined
      ? h.span.class(styles.fallback).children(alt)
      : h.img
          .class(styles.image)
          .style({
            width: `min(100%, ${drawn.width}px, calc(480px * ${drawn.width} / ${drawn.height}))`,
            height: 'auto',
            aspectRatio: `${drawn.width} / ${drawn.height}`,
          })
          .attr('src', drawn.url)
          .attr('alt', alt)
          .attr('width', String(drawn.width))
          .attr('height', String(drawn.height))
  const meta = drawn === undefined ? formatByteSize(sideValue.byteSize) : imageSizeLabel(drawn.width, drawn.height, sideValue.byteSize)
  const canvas = h.div.class(styles.canvas).attr('data-changed-image-canvas', side).children(shown)
  const mounted =
    drawn === undefined
      ? canvas.onMount(
          DrawChangedImage({ mediaType: sideValue.mediaType, bytes: sideValue.bytes }).pipe(
            Mount.map(drawn => gotChangedImageMessage(ChangedImageMessage.ImageDrawn({ diffKey, path: file.path, side, drawn }))),
          ),
        )
      : canvas
  return h.div
    .class(styles.frame)
    .attr('data-changed-image-frame', side)
    .children(h.p.class(styles.label).children(label), mounted, h.p.class(styles.meta).attr('data-changed-image-meta', side).children(meta))
}

export const ChangedImageArea = (
  h: ReviewH,
  options: {
    readonly file: Pick<PullRequestFile, 'path' | 'previousPath' | 'status'>
    readonly pullRequest: PullRequestTarget
    readonly shownDiff: ShownDiff
    readonly diffKey: string
    readonly entry: ChangedImageEntry | undefined
  },
) => {
  const { file, pullRequest, shownDiff, diffKey, entry } = options
  const request = requestFieldsOf(file, shownDiff, pullRequest, diffKey)
  const wrapper = h.div.class(styles.area).ref(ChangedImageAreaRef.at(file.path)).attr('tabIndex', '-1').attr('data-changed-image-area', file.path)

  if (entry === undefined) {
    return wrapper.children(
      h.button
        .attr('type', 'button')
        .class(`${buttonClasses.secondarySm} ${phoneTargets}`)
        .style({ alignSelf: 'flex-start', width: 'fit-content' })
        .attr('data-show-image', file.path)
        .on('click', gotChangedImageMessage(ChangedImageMessage.PressedShowImage(request)))
        .children('Show image'),
    )
  }
  if (entry._tag === 'Reading') {
    return wrapper.children(
      h.div.class(styles.loading).attr('aria-busy', 'true').attr('role', 'status').attr('data-changed-image-loading', file.path).children('Loading image…'),
    )
  }
  if (entry._tag === 'Failed') {
    return wrapper.children(
      h.p.class(styles.problem).attr('role', 'alert').attr('data-changed-image-failure', file.path).children(entry.message),
      h.div.class(styles.actions).children(
        h.button
          .attr('type', 'button')
          .class(`${buttonClasses.secondarySm} ${phoneTargets}`)
          .style({ alignSelf: 'flex-start', width: 'fit-content' })
          .attr('data-retry-image', file.path)
          .on('click', gotChangedImageMessage(ChangedImageMessage.PressedTryAgain(request)))
          .children('Try again'),
      ),
    )
  }
  const frames = [
    SideFrame(h, {
      side: 'before',
      label: 'Before',
      file,
      diffKey,
      sideValue: entry.before,
      drawn: entry.drawn['before'],
    }),
    SideFrame(h, {
      side: 'after',
      label: 'After',
      file,
      diffKey,
      sideValue: entry.after,
      drawn: entry.drawn['after'],
    }),
  ].filter(frame => frame !== null)
  const hasProblem =
    entry.before._tag === 'Unavailable' || entry.after._tag === 'Unavailable' || entry.drawn['before'] === null || entry.drawn['after'] === null
  return wrapper.children(
    frames.length > 0 &&
      h.div
        .class(frames.length === 1 ? styles.framesSingle : styles.frames)
        .attr('data-changed-images', file.path)
        .children(frames),
    hasProblem &&
      h.div.class(styles.actions).children(
        h.button
          .attr('type', 'button')
          .class(`${buttonClasses.secondarySm} ${phoneTargets}`)
          .style({ alignSelf: 'flex-start', width: 'fit-content' })
          .attr('data-retry-image', file.path)
          .on('click', gotChangedImageMessage(ChangedImageMessage.PressedTryAgain(request)))
          .children('Try again'),
      ),
  )
}
