import { Command, Component, UiSchema } from '@effect/ui'
import { Html, HtmlFiles } from '@effect/ui/html'
import { Drawer } from '@effect/ui-kit'
import { css } from '@notrecode/design/css'
import { buttonClasses } from '@notrecode/web-plugin/button-classes'
import { KernelClient } from '@notrecode/web-plugin/client'
import { classes, phoneTargets } from '@notrecode/web-plugin/design'
import { closeGlyph, dialogClasses } from '@notrecode/web-plugin/dialog-chrome'
import { Effect, Schema } from 'effect'
import { maxProjectImageBytes, ProjectImageSource, projectsDetectedImage } from '../projects-contracts.ts'
import { ProjectMark } from './project-mark.ts'

/**
 * A project's picture, the same sheet wherever a project is drawn (T11, VP17): the bubbles' Change image… and, later,
 * the Projects page. A project's mark before → after the pick, then what a person may pick: a photo from their device, a
 * camera shot on a touch screen, the icon the repository itself carries (when a set picture can go back to it) or the
 * initials. One button, "Use this picture", hands the pick up as `Chosen` (`null` clears a set picture); the page command
 * `page.threads.project.image` applies it through `projects.setImage`, whose refusals the page shows with their hint.
 *
 * A picked file is read or shrunk here (`ShrinkImage`): a picture of a type and size a project keeps is read as is, a
 * heavy photo is resized on a canvas to fit 256 KB, and anything else is refused in place with the hint.
 */

const imageAccept = 'image/png,image/jpeg,image/webp,image/svg+xml'
const acceptedTypes = new Set(imageAccept.split(','))
const pickedImageHint = 'Pick a PNG, JPEG, WebP or SVG under 256 KB.'

/** The sheet's own events to whoever draws it: a pick to apply, or dismissed. */
export const ProjectImageSheetEvents = UiSchema.TaggedEnum({
  Closed: {},
  Chosen: { path: Schema.String, image: Schema.NullOr(Schema.String) },
})

/** The sheet's messages: picked files and their answer, the repository's icon read, and the button. */
export const ProjectImageMessage = UiSchema.TaggedEnum({
  FilesPicked: { files: Schema.Array(Schema.instanceOf(File)) },
  /** `ShrinkImage` answered with the picture the person picked (`image`, a `data:` URL). */
  Picked: { image: Schema.String },
  /** The file is not one a project keeps (or could not be read or shrunk): why, in words the sheet shows. */
  Refused: { message: Schema.String },
  /** Use this project's picture file / Back to initials: the next "Use this picture" clears a set picture. */
  Cleared: {},
  /** `projects.detectedImage` answered the logo or favicon the folder carries, if any. */
  Detected: { image: Schema.NullOr(Schema.String) },
  /** `projects.detectedImage` could not be read: neither the repository's icon nor Back to initials is offered. */
  DetectFailed: {},
  /** "Use this picture" pressed: emits `Chosen` with the pick. */
  Used: {},
  /** Closed: the ×, the backdrop or the drawer swiped down: emits `Closed`. */
  Dismissed: {},
})

/**
 * `projects.detectedImage` for the sheet: the logo or favicon found in the folder, even when a set picture is showing,
 * so a person can go back to it. A failed read offers neither the repository's icon nor Back to initials.
 */
export class LoadDetected extends Command.Service<LoadDetected>()('project-image/LoadDetected', {
  args: { path: Schema.String },
  success: ProjectImageMessage,
  mode: 'switch',
}) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const client = yield* KernelClient

      return ({ path }: { readonly path: string }) =>
        client.invoke(projectsDetectedImage, { path }).pipe(
          Effect.map(result => ProjectImageMessage.Detected({ image: result.image })),
          Effect.catch(() => Effect.succeed(ProjectImageMessage.DetectFailed())),
        )
    }),
  )
}

/** The browser could not decode or encode the picked file as an image. */
class PickedImageUnreadable extends Schema.TaggedError<PickedImageUnreadable>()('PickedImageUnreadable', {
  message: Schema.String,
  hint: Schema.String,
}) {}

const unreadable = (what: string) => (cause: unknown) =>
  new PickedImageUnreadable({
    message: `${what}: ${cause instanceof Error ? cause.message : String(cause)}`,
    hint: pickedImageHint,
  })

/** A heavy photo drawn at most `side` px on its long side and encoded at `quality`: WebP, or PNG where the browser cannot. */
const encodeAt = (bitmap: ImageBitmap, side: number, quality: number): Effect.Effect<Blob | undefined> =>
  Effect.tryPromise({
    try: async () => {
      if (typeof OffscreenCanvas === 'undefined') return undefined
      const scale = Math.min(1, side / Math.max(bitmap.width, bitmap.height))
      const width = Math.max(1, Math.round(bitmap.width * scale))
      const height = Math.max(1, Math.round(bitmap.height * scale))
      const canvas = new OffscreenCanvas(width, height)
      const context = canvas.getContext('2d')
      if (context === null) return undefined
      context.imageSmoothingQuality = 'high'
      context.drawImage(bitmap, 0, 0, width, height)
      const webp = await canvas.convertToBlob({ type: 'image/webp', quality })
      return webp.type === 'image/webp' ? webp : await canvas.convertToBlob({ type: 'image/png' })
    },
    catch: unreadable('the image could not be encoded'),
  }).pipe(Effect.catchTag('PickedImageUnreadable', () => Effect.succeed(undefined)))

const shrinkSides = [512, 384, 256, 192, 128] as const
const shrinkQualities = [0.9, 0.75] as const

/** A picture too heavy for a project resized on a canvas until it fits 256 KB; `undefined` when the browser cannot. */
const shrinkPhoto = (file: File): Effect.Effect<string | undefined> =>
  Effect.tryPromise({
    try: () => createImageBitmap(file),
    catch: unreadable('the image could not be decoded'),
  }).pipe(
    Effect.catchTag('PickedImageUnreadable', () => Effect.succeed(undefined)),
    Effect.flatMap(bitmap => {
      if (bitmap === undefined) return Effect.succeed(undefined)
      const attempt = Effect.gen(function* () {
        for (const side of shrinkSides) {
          for (const quality of shrinkQualities) {
            const blob = yield* encodeAt(bitmap, side, quality)
            if (blob === undefined || blob.size > maxProjectImageBytes) continue
            const read = yield* HtmlFiles.readAsDataUrl(blob).pipe(Effect.option)
            if (read._tag === 'Some') return read.value
          }
        }

        return undefined
      })
      return attempt.pipe(Effect.ensuring(Effect.sync(() => bitmap.close())))
    }),
  )

const readPicked = (file: Blob): Effect.Effect<typeof ProjectImageMessage.Type> =>
  HtmlFiles.readAsDataUrl(file).pipe(
    Effect.map(image => ProjectImageMessage.Picked({ image })),
    Effect.catch(() => Effect.succeed(ProjectImageMessage.Refused({ message: pickedImageHint }))),
  )

/**
 * What one picked file becomes: read as is when a project keeps it (PNG, JPEG, WebP or SVG of at most 256 KB), shrunk
 * on a canvas when a heavy photo still fits, refused otherwise. An SVG over the limit is not a raster a canvas can
 * shrink, so it is refused with the hint.
 */
export const pickedImage = (file: File): Effect.Effect<typeof ProjectImageMessage.Type> => {
  if (!acceptedTypes.has(file.type)) return Effect.succeed(ProjectImageMessage.Refused({ message: pickedImageHint }))
  if (file.size <= maxProjectImageBytes) return readPicked(file)
  if (file.type === 'image/svg+xml') return Effect.succeed(ProjectImageMessage.Refused({ message: pickedImageHint }))

  return shrinkPhoto(file).pipe(
    Effect.map(image => (image === undefined ? ProjectImageMessage.Refused({ message: pickedImageHint }) : ProjectImageMessage.Picked({ image }))),
  )
}

/** Reads or shrinks the picked file (`ShrinkImage`) so a heavy photo fits and a bad file says why. */
export class ShrinkImage extends Command.Service<ShrinkImage>()('project-image/ShrinkImage', {
  args: { path: Schema.String, file: Schema.instanceOf(File) },
  success: ProjectImageMessage,
  mode: 'switch',
}) {
  static readonly layer = this.toLayer(Effect.succeed(({ file }: { readonly path: string; readonly file: File }) => pickedImage(file)))
}

const ProjectImageSheetProps = Schema.Struct({
  id: Schema.String,
  path: Schema.String,
  name: Schema.String,
  image: Schema.NullOr(Schema.String),
  imageSource: Schema.NullOr(ProjectImageSource),
  open: Schema.Boolean,
})

const Picked = Schema.Struct({ image: Schema.NullOr(Schema.String) })

const ProjectImageSheetModel = Schema.Struct({
  /** What "Use this picture" sends: `null` until a row or a file picks one; `image: null` clears a set picture. */
  picked: Schema.NullOr(Picked),
  /** The logo or favicon found in the folder (`projects.detectedImage`); `null` while reading or when there is none. */
  detected: Schema.NullOr(Schema.String),
  /** `projects.detectedImage` answered: the repository's icon or Back to initials may show. */
  detectedLoaded: Schema.Boolean,
  /** Why the last picked file was not used, shown in the sheet. */
  error: Schema.String,
  /** A touch screen (`pointer: coarse`): the camera takes a photo too. */
  touch: Schema.Boolean,
})

const styles = {
  handle: css.class({ width: '36px', height: '4px', marginInline: 'auto', marginBottom: 1, borderRadius: 'full', backgroundColor: 'border-strong' }),
  head: css.class({ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 1 }),
  title: css.class({ margin: 0, fontSize: 'base', fontWeight: 'semibold', lineHeight: 'snug', color: 'fg' }),
  // Bottom sheet on a phone, a ≤420 px dialog centred on a desktop (the kit Drawer draws both).
  sheet: css.class({
    position: 'relative',
    boxSizing: 'border-box',
    display: 'flex',
    flexDirection: 'column',
    gap: 1.5,
    width: '100%',
    maxWidth: '420px',
    maxHeight: 'min(90dvh, 720px)',
    overflowY: 'auto',
    overscrollBehavior: 'contain',
    padding: 2,
    borderWidth: '1px',
    borderStyle: 'solid',
    borderColor: 'border',
    borderRadius: 'lg',
    backgroundColor: 'bg-raised',
    boxShadow: 'palette',
    color: 'fg',
    pointerEvents: 'auto',
    outline: 'none',
    phone: {
      maxHeight: '88dvh',
      paddingBottom: 2.5,
      borderBottomLeftRadius: 0,
      borderBottomRightRadius: 0,
      borderBottomWidth: 'none',
    },
  }),
  preview: css.class({ display: 'flex', alignItems: 'center', justifyContent: 'center', gap: 2, paddingBlock: 1 }),
  stage: css.class({ display: 'flex', flexDirection: 'column', alignItems: 'center', gap: 0.5 }),
  stageLabel: css.class({ color: 'fg-subtle', fontSize: 'xs' }),
  arrow: css.class({ color: 'fg-subtle', fontSize: 'base' }),
  caption: css.class({ margin: 0, color: 'fg-muted', fontSize: 'sm', textAlign: 'center' }),
  rows: css.class({ display: 'flex', flexDirection: 'column', gap: 'px' }),
  row: css.class({
    display: 'flex',
    alignItems: 'center',
    justifyContent: 'space-between',
    gap: 1,
    width: '100%',
    minHeight: '44px',
    paddingInline: 1,
    paddingBlock: 0,
    borderWidth: 0,
    borderRadius: 'md',
    backgroundColor: 'transparent',
    color: 'fg',
    fontFamily: 'sans',
    fontSize: 'base',
    textAlign: 'left',
    cursor: 'pointer',
    _hover: { backgroundColor: 'bg-hover' },
    _focusVisible: { outlineWidth: '2px', outlineStyle: 'solid', outlineColor: 'focus', outlineOffset: '1px' },
  }),
  rowLabel: css.class({ flex: 1, minWidth: 0 }),
  rowChosen: css.class({ color: 'accent', fontSize: 'sm' }),
  fileInput: css.class({
    position: 'absolute',
    width: '1px',
    height: '1px',
    overflow: 'hidden',
    clipPath: 'inset(50%)',
    whiteSpace: 'nowrap',
    // The input is drawn by its label, the row right after it: the keyboard's ring goes there.
    '&:focus-visible + label': { outlineWidth: '2px', outlineStyle: 'solid', outlineColor: 'focus', outlineOffset: '1px' },
  }),
  error: css.class({ margin: 0, color: 'danger-ink', fontSize: 'sm' }),
  actions: css.class({ display: 'flex', justifyContent: 'flex-end', gap: 1, marginTop: 0.5 }),
}

const ProjectImageSheetDef = Html.component({
  name: 'ProjectImageSheet',
  props: ProjectImageSheetProps,
  model: ProjectImageSheetModel,
  message: ProjectImageMessage,
  events: ProjectImageSheetEvents,
})

export const ProjectImageSheetNoDeps = ProjectImageSheetDef.make({
  init: $ => {
    const base = $.set({
      picked: null,
      detected: null,
      detectedLoaded: false,
      error: '',
      touch: typeof window !== 'undefined' && typeof window.matchMedia === 'function' && window.matchMedia('(pointer: coarse)').matches,
    })
    // Only a set picture can go back to the one the folder carries; without one no repository read runs.
    return $.props.open && $.props.imageSource === 'set' ? base.run(LoadDetected.make({ path: $.props.path })) : base
  },
  update: {
    FilesPicked: ($, { files }) => {
      const file = files[0]
      return file === undefined ? $.evolve({}) : $.evolve({ picked: null, error: '' }).run(ShrinkImage.make({ path: $.props.path, file }))
    },
    Picked: ($, { image }) => $.evolve({ picked: { image }, error: '' }),
    Refused: ($, { message }) => $.evolve({ picked: null, error: message }),
    Cleared: $ => $.evolve({ picked: { image: null }, error: '' }),
    Detected: ($, { image }) => $.evolve({ detected: image, detectedLoaded: true }),
    DetectFailed: $ => $.evolve({ detected: null, detectedLoaded: true }),
    Used: $ => ($.model.picked === null ? $.evolve({}) : $.emit(ProjectImageSheetEvents.Chosen({ path: $.props.path, image: $.model.picked.image }))),
    Dismissed: $ => $.emit(ProjectImageSheetEvents.Closed()),
  },
  view: (h, model) => {
    const props = h.props
    const picked = model.picked
    const after = picked === null ? props.image : (picked.image ?? model.detected)
    const photoId = `${props.id}-photos`
    const cameraId = `${props.id}-camera`
    const cleared = picked !== null && picked.image === null ? [h.span.class(styles.rowChosen).children('Chosen')] : []
    const rows = [
      h.input
        .key('choose-photos-input')
        .attr('id', photoId)
        .attr('type', 'file')
        .attr('accept', imageAccept)
        .class(styles.fileInput)
        .on('change', ({ files }) => ProjectImageMessage.FilesPicked({ files: [...files] })),
      h.label
        .key('choose-photos')
        .attr('for', photoId)
        .attr('data-project-image-choice', 'photos')
        .class(styles.row)
        .children(
          h.span.class(styles.rowLabel).children('Choose from photos'),
          ...(picked !== null && picked.image !== null ? [h.span.class(styles.rowChosen).children('Chosen')] : []),
        ),
      ...(model.touch
        ? [
            h.input
              .key('take-photo-input')
              .attr('id', cameraId)
              .attr('type', 'file')
              .attr('accept', imageAccept)
              .attr('capture', 'environment')
              .class(styles.fileInput)
              .on('change', ({ files }) => ProjectImageMessage.FilesPicked({ files: [...files] })),
            h.label
              .key('take-photo')
              .attr('for', cameraId)
              .attr('data-project-image-choice', 'camera')
              .class(styles.row)
              .children(h.span.class(styles.rowLabel).children('Take a photo')),
          ]
        : []),
      ...(props.imageSource === 'set' && model.detectedLoaded && model.detected !== null
        ? [
            h.button
              .key('use-repository')
              .attr('type', 'button')
              .attr('data-project-image-choice', 'repository')
              .attr('aria-pressed', String(picked !== null && picked.image === null))
              .class(styles.row)
              .on('click', ProjectImageMessage.Cleared())
              .children(h.span.class(styles.rowLabel).children("Use this project's picture file"), ...cleared),
          ]
        : []),
      ...(props.imageSource === 'set' && model.detectedLoaded && model.detected === null
        ? [
            h.button
              .key('use-initials')
              .attr('type', 'button')
              .attr('data-project-image-choice', 'initials')
              .attr('aria-pressed', String(picked !== null && picked.image === null))
              .class(styles.row)
              .on('click', ProjectImageMessage.Cleared())
              .children(h.span.class(styles.rowLabel).children('Back to initials'), ...cleared),
          ]
        : []),
    ]
    return Drawer(h, {
      key: 'project-image-sheet',
      props: { open: props.open, id: `${props.id}-drawer`, swipeDirection: 'down' },
      onEmit: {
        RequestedOpen: () => undefined,
        RequestedClose: () => ProjectImageMessage.Dismissed(),
        Settled: () => undefined,
        Snapped: () => undefined,
      },
      view: drawer =>
        h.div.children(
          drawer.portal(h.dialog.attr('role', 'presentation'))?.children(
            drawer.backdrop(h.div.class(dialogClasses.backdrop).attr('aria-hidden', 'true').on('click', ProjectImageMessage.Dismissed())),
            drawer.viewport(h.div.class(dialogClasses.layer)).children(
              drawer
                .popup(
                  h.div
                    .attrs({ role: 'dialog', 'aria-modal': 'true', 'aria-label': `Picture of ${props.name}` })
                    .attr('data-project-image-sheet', props.path)
                    .class(classes(styles.sheet, phoneTargets)),
                )
                .children(
                  h.div.class(styles.handle).attr('aria-hidden', 'true'),
                  h.div
                    .class(styles.head)
                    .children(
                      h.h2.class(styles.title).children('Project picture'),
                      h.button
                        .attr('type', 'button')
                        .attr('aria-label', 'Close')
                        .attr('data-project-image-close', '')
                        .class(dialogClasses.close)
                        .on('click', ProjectImageMessage.Dismissed())
                        .children(closeGlyph(h)),
                    ),
                  h.div.class(styles.preview).children(
                    h.div
                      .attr('data-project-image-before', '')
                      .class(styles.stage)
                      .children(ProjectMark.draw(h, { name: props.name, icon: props.image, size: 'large' }), h.span.class(styles.stageLabel).children('Now')),
                    h.span.attr('aria-hidden', 'true').class(styles.arrow).children('→'),
                    h.div
                      .attr('data-project-image-after', '')
                      .class(styles.stage)
                      .children(ProjectMark.draw(h, { name: props.name, icon: after, size: 'large' }), h.span.class(styles.stageLabel).children('After')),
                  ),
                  h.p.class(styles.caption).children('Shown wherever this project is named'),
                  h.div.class(styles.rows).children(...rows),
                  ...(model.error === '' ? [] : [h.p.attr('role', 'alert').attr('data-project-image-error', '').class(styles.error).children(model.error)]),
                  h.div.class(styles.actions).children(
                    h.button
                      .attr('type', 'button')
                      .attr('data-project-image-use', '')
                      .attr('disabled', picked === null ? '' : undefined)
                      .class(buttonClasses.primary)
                      .on('click', ProjectImageMessage.Used())
                      .children('Use this picture'),
                  ),
                ),
            ),
          ),
        ),
    })
  },
})

/** The shared picture sheet on Effect UI: its reads and the file it shrinks go through the page's connection. */
export const ProjectImageSheet = ProjectImageSheetNoDeps.pipe(Component.provide([LoadDetected.layer, ShrinkImage.layer]))
