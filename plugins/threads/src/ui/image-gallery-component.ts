import { Mount, UiSchema } from '@effect/ui'
import { Html } from '@effect/ui/html'
import { type AlertDialogParts, Dialog } from '@effect/ui-kit'
import { Match, Schema } from 'effect'
import { classes, phoneTargets, srOnly, truncate } from '@notrecode/web-plugin/design'
import { css } from '@notrecode/design/css'
import { iconMasks } from '@notrecode/web-plugin/icons'
import { closeGlyph } from '@notrecode/web-plugin/dialog-chrome'
import { ImageAction, inlineImageMenu } from './image-menu-component.ts'
import { GalleryKeys, ImageZoom, PannedFields, ToggledFields, Zoom, ZoomedFields, type ZoomGesture, ZoomImage } from './image-zoom.ts'

/**
 * DSH's image gallery: a thread's images at full size, one at a time, opened from a thumbnail in a sent message or an
 * image a message names. ← and → (or the side buttons) walk every image the thread holds, in the order they were sent
 * or named, and the strip under it (DSH's r5-img3) jumps to any of them; a press outside, Escape or Close shuts it. A
 * plain dialog, loaded with the first opened image. The thread view owns which image is open (`page.thread.image.*`),
 * so this draws and reports: a jump is a step by the distance to it. An image still being read draws an empty frame.
 *
 * The picture zooms for real (`image-zoom.ts`): ⌘/Ctrl + wheel and a pinch around the point they turn on, a drag pans
 * while zoomed, a double click (a double tap) goes to the picture's own pixels and back, `+` `−` `0` are the keys, and a
 * step to another image starts fitted again.
 */

const Image = Schema.Struct({
  uri: Schema.String,
  name: Schema.String,
  /** What the viewer draws: the whole picture once it is read, its preview until then, `''` while neither is. */
  src: Schema.String,
  /** What the strip draws: the preview, never the whole picture. */
  thumb: Schema.String,
  /**
   * Its number among the images of its message or of the draft, as a message's "Image 2" names it (owner round 33):
   * the strip says it. `null` for an image a message only names.
   */
  number: Schema.NullOr(Schema.Number),
})

const numbered = (image: typeof Image.Type) => (image.number === null ? image.name : `Image ${image.number}, ${image.name}`)

/** An image's right-click menu while the gallery is open: drawn inside the dialog, which sits in the page's top layer. */
const OpenMenu = Schema.Struct({ uri: Schema.String, x: Schema.Number, y: Schema.Number, revealable: Schema.Boolean })

const GalleryProps = Schema.Struct({ images: Schema.Array(Image), index: Schema.Number, menu: Schema.NullOr(OpenMenu) })

const GalleryMessage = UiSchema.TaggedEnum({
  Closed: {},
  Stepped: { delta: Schema.Number },
  /** A right click on the shown image or a strip thumbnail: the thread view opens the image's menu at the pointer. */
  OpenedMenu: { uri: Schema.String, x: Schema.Number, y: Schema.Number },
  PickedMenu: { action: ImageAction },
  ClosedMenu: {},
  /** A picture did not load from `src`: the thread view asks for a fresh read handle. */
  BrokeImage: { uri: Schema.String, src: Schema.String },
  /** The picture's own gestures, from `image-zoom.ts`: the scale and the pan they ask for. */
  Zoomed: ZoomedFields,
  Panned: PannedFields,
  Toggled: ToggledFields,
  Fitted: {},
})
type GalleryMessage = typeof GalleryMessage.Type

const GalleryEvents = UiSchema.TaggedEnum({
  Closed: {},
  Stepped: { delta: Schema.Number },
  OpenedMenu: { uri: Schema.String, x: Schema.Number, y: Schema.Number },
  PickedMenu: { action: ImageAction },
  ClosedMenu: {},
  BrokeImage: { uri: Schema.String, src: Schema.String },
})

const side = css.class({
  position: 'absolute',
  top: '50%',
  transform: 'translateY(-50%)',
  display: 'grid',
  placeItems: 'center',
  width: '40px',
  height: '40px',
  border: 0,
  borderRadius: 'full',
  backgroundColor: 'bg-raised',
  color: 'fg',
  cursor: 'pointer',
  boxShadow: 'raised',
  _hover: { backgroundColor: 'bg-hover' },
  _disabled: { opacity: 0.4, cursor: 'default' },
})

/**
 * The height a picture may take, so its caption, Close and the strip are never drawn over each other, at any window size.
 * Under the picture: a gap of 8 px and the caption's one line (52 px with a phone's Close). Under those, `stripRoom`: 8 px,
 * the strip (56 px, and 12 px where its scroll bar takes room) and 16 px to the edge; a lone picture has only the edge.
 */
const stripRoom = '92px'
const pictureRoom = { many: 'calc(100dvh - 168px)', one: 'calc(100dvh - 92px)' } as const

const thumbBox = { width: '64px', height: '44px', borderRadius: 'sm', phone: { width: '48px', height: '36px' } } as const

const styles = {
  // Blurred as a phone's is, where the preset does it for every open popover: the caption and the strip lie on the page.
  backdrop: css.class({ position: 'fixed', inset: 0, backgroundColor: 'backdrop', backdropFilter: 'blur(6px)', phone: { backdropFilter: 'none' } }),
  viewport: css.class({ position: 'fixed', inset: 0, display: 'grid', placeItems: 'center' }),
  overStrip: css.class({ paddingTop: 2, gridTemplateRows: `minmax(0, 1fr) ${stripRoom}` }),
  popup: css.class({ position: 'relative', display: 'flex', flexDirection: 'column', alignItems: 'center', gap: 1, maxWidth: '92vw' }),
  // The picture's box, which clips it: zoomed, it is a window onto the picture, as every photo viewer's stage is.
  stage: css.class({ position: 'relative', display: 'block', overflow: 'hidden', borderRadius: 'lg', backgroundColor: 'bg' }),
  // Fit, then the picture's own pixels around the pointer: a wheel is a zoom, a drag a pan, a double tap a toggle.
  image: css.class({
    display: 'block',
    maxWidth: '88vw',
    objectFit: 'contain',
    borderRadius: 'lg',
    backgroundColor: 'bg',
    cursor: 'zoom-in',
    touchAction: 'none',
    userSelect: 'none',
    willChange: 'transform',
  }),
  // One or the other, never both: two classes that set one property do not override each other.
  alone: css.class({ maxHeight: pictureRoom.one }),
  overStripHeight: css.class({ maxHeight: pictureRoom.many }),
  zoomed: css.class({ cursor: 'grab', _active: { cursor: 'grabbing' } }),
  // A card on the scrim: readable over it in either theme.
  caption: css.class({
    display: 'flex',
    alignItems: 'center',
    gap: 1.5,
    maxWidth: '92vw',
    boxSizing: 'border-box',
    paddingBlock: 0.5,
    paddingLeft: 1.5,
    paddingRight: 0.5,
    borderRadius: 'md',
    backgroundColor: 'bg-raised',
    color: 'fg-muted',
    fontSize: 'sm',
  }),
  pending: css.class({
    display: 'grid',
    placeItems: 'center',
    width: 'min(480px, 80vw)',
    height: '300px',
    maxHeight: pictureRoom.many,
    borderRadius: 'lg',
    backgroundColor: 'bg-raised',
    color: 'fg-muted',
    fontSize: 'sm',
  }),
  strip: css.class({
    position: 'fixed',
    bottom: '16px',
    left: '50%',
    transform: 'translateX(-50%)',
    display: 'flex',
    gap: 0.5,
    maxWidth: '92vw',
    padding: 0.5,
    overflowX: 'auto',
    borderRadius: 'lg',
    backgroundColor: 'bg-raised',
    boxShadow: 'raised',
  }),
  thumb: css.class({
    flex: 'none',
    display: 'block',
    padding: 0,
    borderWidth: '2px',
    borderStyle: 'solid',
    borderColor: 'transparent',
    borderRadius: 'md',
    backgroundColor: 'transparent',
    cursor: 'pointer',
    _hover: { borderColor: 'border-strong' },
    '&[aria-current="true"]': { borderColor: 'accent' },
    // Each message's images (and the draft's) are one run, numbered from 1: a gap sets the next run apart.
    '&[data-run-start]:not(:first-child)': { marginLeft: 1.5 },
    _focusVisible: { outlineWidth: '2px', outlineStyle: 'solid', outlineColor: 'focus', outlineOffset: '1px' },
  }),
  thumbFrame: css.class({ position: 'relative', display: 'block' }),
  thumbNumber: css.class({
    position: 'absolute',
    left: '2px',
    bottom: '2px',
    minWidth: '16px',
    paddingInline: 0.5,
    borderRadius: 'sm',
    backgroundColor: 'bg-inverse',
    color: 'fg-inverse',
    fontSize: '2xs',
    lineHeight: 'tight',
    textAlign: 'center',
    fontVariantNumeric: 'tabular-nums',
  }),
  thumbImage: css.class(thumbBox, { display: 'block', objectFit: 'cover', backgroundColor: 'bg-muted' }),
  thumbEmpty: css.class(thumbBox, { display: 'block', backgroundColor: 'bg-muted' }),
  flipped: css.class({ transform: 'scaleX(-1)' }),
  previous: classes(side, css.class({ left: '-56px', phone: { left: '4px' } })),
  next: classes(side, css.class({ right: '-56px', phone: { right: '4px' } })),
  // A square on the scrim, the page's × in it: a ghost square would vanish over a dark picture.
  close: css.class({
    display: 'inline-flex',
    alignItems: 'center',
    justifyContent: 'center',
    flex: 'none',
    width: '32px',
    height: '32px',
    padding: 0,
    border: 0,
    borderRadius: 'md',
    backgroundColor: 'bg-raised',
    color: 'fg',
    cursor: 'pointer',
    _hover: { backgroundColor: 'bg-hover' },
  }),
}

const GalleryDef = Html.component({
  name: 'ImageGallery',
  props: GalleryProps,
  model: Schema.Struct({ zoom: Zoom }),
  message: GalleryMessage,
  events: GalleryEvents,
})

/** The picture the gallery shows now: the only one the stored zoom was made on. */
const shownUri = (props: typeof GalleryProps.Type) => props.images[props.index]?.uri ?? ''

/** The component's message for a gesture the picture reported. */
const fromGesture = (gesture: ZoomGesture): GalleryMessage =>
  Match.valueTags(gesture, {
    Zoomed: zoomed => GalleryMessage.Zoomed({ factor: zoomed.factor, cx: zoomed.cx, cy: zoomed.cy, box: zoomed.box }),
    Panned: panned => GalleryMessage.Panned({ dx: panned.dx, dy: panned.dy, box: panned.box }),
    Toggled: toggled => GalleryMessage.Toggled({ cx: toggled.cx, cy: toggled.cy, actual: toggled.actual, box: toggled.box }),
    Fitted: () => GalleryMessage.Fitted(),
  })

export const ImageGallery = GalleryDef.make({
  // A picture opens fitted: nothing is zoomed until the reader says so.
  init: () => ({ zoom: ImageZoom.fitted('') }),
  update: {
    Closed: $ => $.evolve({ zoom: ImageZoom.fitted('') }).emit(GalleryEvents.Closed()),
    // Another picture is a fresh one: it opens fitted, and the strip's jump is a step by the distance to it.
    Stepped: ($, { delta }) => $.evolve({ zoom: ImageZoom.fitted('') }).emit(GalleryEvents.Stepped({ delta })),
    OpenedMenu: ($, { uri, x, y }) => $.emit(GalleryEvents.OpenedMenu({ uri, x, y })),
    PickedMenu: ($, { action }) => $.emit(GalleryEvents.PickedMenu({ action })),
    ClosedMenu: $ => $.emit(GalleryEvents.ClosedMenu()),
    BrokeImage: ($, { uri, src }) => $.emit(GalleryEvents.BrokeImage({ uri, src })),
    Zoomed: ($, input) => $.evolve({ zoom: ImageZoom.around(ImageZoom.of($.model.zoom, shownUri($.props)), input) }),
    Panned: ($, input) => $.evolve({ zoom: ImageZoom.panned(ImageZoom.of($.model.zoom, shownUri($.props)), input) }),
    Toggled: ($, input) => $.evolve({ zoom: ImageZoom.toggled(ImageZoom.of($.model.zoom, shownUri($.props)), input) }),
    Fitted: $ => $.evolve({ zoom: ImageZoom.fitted(shownUri($.props)) }),
  },
  view: (h, model) => {
    const images = h.props.images
    const current = images[h.props.index]
    const many = images.length > 1
    const menu = h.props.menu
    // The stored zoom is drawn only on the picture it was made on: any other one opens fitted.
    const zoom = ImageZoom.of(model.zoom, current?.uri ?? '')
    return Dialog(h, {
      props: { open: current !== undefined, id: 'image-gallery' },
      // Escape with the menu open closes the menu, not the gallery under it.
      onEmit: {
        RequestedOpen: () => undefined,
        RequestedClose: () => (menu === null ? GalleryMessage.Closed() : GalleryMessage.ClosedMenu()),
        Settled: () => undefined,
      },
      view: (dialog: AlertDialogParts) =>
        h.div
          .attr('data-part', 'image-gallery')
          .onMount(GalleryKeys({}).pipe(Mount.map(({ delta }) => GalleryMessage.Stepped({ delta }))))
          .children(
            dialog.portal(h.dialog)?.children(
              dialog.backdrop(h.div.class(styles.backdrop)),
              dialog.viewport(h.div.class(classes(styles.viewport, many && styles.overStrip))).children(
                dialog.popup(h.div.class(styles.popup)).children(
                  dialog.title(h.h2.class(srOnly)).children(current?.name ?? 'Image'),
                  current === undefined
                    ? []
                    : current.src === ''
                      ? h.div.class(styles.pending).attr('aria-busy', 'true').attr('data-gallery-image', current.uri).children('Reading the image…')
                      : h.div
                          // A stage per picture: the one before is never left on screen under the next one's name.
                          .key(`stage:${current.uri}`)
                          .class(styles.stage)
                          .attr('data-part', 'gallery-stage')
                          .attr('data-gallery-zoom', String(Math.round(zoom.scale * 100)))
                          // The stage holds the gestures: its box is the fitted picture's, and a transformed picture's own
                          // rect is its scaled one.
                          .onMount(ZoomImage({ uri: current.uri }).pipe(Mount.map(fromGesture)))
                          .children(
                            h.img
                              .class(classes(styles.image, many ? styles.overStripHeight : styles.alone, zoom.scale > 1 && styles.zoomed))
                              .attr('fetchpriority', 'high')
                              .attr('src', current.src)
                              .on('error', GalleryMessage.BrokeImage({ uri: current.uri, src: current.src }))
                              .attr('alt', current.name)
                              .attr('data-gallery-image', current.uri)
                              .attr(
                                'data-tip',
                                zoom.scale > 1
                                  ? 'Drag to pan; double-click or press 0 for fit'
                                  : 'Pinch or ⌘/Ctrl + scroll to zoom; double-click for actual size',
                              )
                              .style(zoom.scale === 1 ? {} : { transform: ImageZoom.transform(zoom), transformOrigin: '0 0' })
                              .on('contextmenu', ({ x, y }) => GalleryMessage.OpenedMenu({ uri: current.uri, x, y }), { preventDefault: true }),
                          ),
                  ...(many
                    ? [
                        h.button
                          .attr('type', 'button')
                          .class(classes(styles.previous, phoneTargets))
                          .attr('aria-label', 'Previous image')
                          .attr('disabled', h.props.index === 0 ? '' : undefined)
                          .on('click', GalleryMessage.Stepped({ delta: -1 }))
                          .children(h.span.class(classes(iconMasks.chevron, styles.flipped)).attr('aria-hidden', 'true')),
                        h.button
                          .attr('type', 'button')
                          .class(classes(styles.next, phoneTargets))
                          .attr('aria-label', 'Next image')
                          .attr('disabled', h.props.index === images.length - 1 ? '' : undefined)
                          .on('click', GalleryMessage.Stepped({ delta: 1 }))
                          .children(h.span.class(iconMasks.chevron).attr('aria-hidden', 'true')),
                      ]
                    : []),
                  h.div
                    .class(styles.caption)
                    .attr('data-part', 'gallery-caption')
                    .children(
                      h.span
                        .class(truncate)
                        .attr('data-tip', current?.name)
                        .attr('data-part', 'gallery-count')
                        .children(
                          // The place among everything the arrows walk, whichever message holds it.
                          current === undefined ? '' : many ? `${h.props.index + 1} of ${images.length} · ${current.name}` : current.name,
                        ),
                      // How far in the picture is, in the reader's words, the moment it is not fitted: the one number a
                      // zoom needs to say.
                      zoom.scale !== 1 &&
                        h.span
                          .attr('data-part', 'gallery-zoom')
                          .attr('role', 'status')
                          .children(`${Math.round(zoom.scale * 100)}%`),
                      dialog
                        .initialFocus(h.button)
                        .attr('type', 'button')
                        .class(classes(styles.close, phoneTargets))
                        .attr('id', 'image-gallery-close')
                        .attr('aria-label', 'Close')
                        .on('click', GalleryMessage.Closed())
                        .children(closeGlyph(h)),
                    ),
                  ...(many
                    ? [
                        h.div
                          .class(styles.strip)
                          .attr('role', 'group')
                          .attr('aria-label', 'Images')
                          .attr('data-part', 'gallery-strip')
                          .children(
                            ...images.map((image, index) =>
                              h.button
                                .key(image.uri)
                                .attr('type', 'button')
                                .class(styles.thumb)
                                .attr('data-gallery-thumb', image.uri)
                                .attr('aria-label', numbered(image))
                                .attr('aria-current', index === h.props.index ? 'true' : undefined)
                                .attr('data-run-start', image.number === 1 ? '' : undefined)
                                .on('click', GalleryMessage.Stepped({ delta: index - h.props.index }))
                                .on('contextmenu', ({ x, y }) => GalleryMessage.OpenedMenu({ uri: image.uri, x, y }), { preventDefault: true })
                                .children(
                                  h.span.class(styles.thumbFrame).children(
                                    image.thumb === ''
                                      ? h.span.class(styles.thumbEmpty)
                                      : h.img
                                          .class(styles.thumbImage)
                                          // Behind the open picture: a browser fetches six at a time from one server.
                                          .attr('fetchpriority', 'low')
                                          .attr('src', image.thumb)
                                          .attr('alt', '')
                                          .attr('aria-hidden', 'true')
                                          .on('error', GalleryMessage.BrokeImage({ uri: image.uri, src: image.thumb })),
                                    image.number !== null &&
                                      h.span
                                        .class(styles.thumbNumber)
                                        .attr('data-part', 'thumb-number')
                                        .attr('aria-hidden', 'true')
                                        .children(String(image.number)),
                                  ),
                                ),
                            ),
                          ),
                      ]
                    : []),
                ),
              ),
              // In the dialog, after its viewport: the modal makes everything outside it inert (owner round 12).
              menu !== null &&
                inlineImageMenu(h, {
                  ...menu,
                  pick: action => GalleryMessage.PickedMenu({ action }),
                  close: GalleryMessage.ClosedMenu(),
                }),
            ),
          ),
    })
  },
})
