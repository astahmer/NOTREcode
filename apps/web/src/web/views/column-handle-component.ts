import { Command, Component, Mount, Subscription, UiSchema } from '@effect/ui'
import { Html } from '@effect/ui/html'
import { Effect, Option, Queue, Schema, Stream } from 'effect'
import { ColumnHandle } from '@notrecode/web-plugin/column-handle'
import { documentColumnClass, documentColumnFallback } from '@notrecode/web-plugin/document-column'
import { PanelUrl } from '@notrecode/web-plugin/url-state'
import { css } from '@notrecode/design/css'
import { DocumentWidth } from '../document-width.ts'
import { KernelClient } from '../kernel-client.ts'
import { PageUrl } from '../url-state.ts'
import { followWebSettings } from '../web-settings.ts'

/**
 * The shell's use of the one width handle (`@notrecode/web-plugin/column-handle`): a centred column's left edge, drawn
 * while the pointer is near it. Drag it (the column is centred, so its width is twice the pointer's distance from the
 * centre), nudge it with the arrow keys, or double-click it (or press Home) to go back to the default.
 *
 * Two things use it here. The thread panel's conversation column (`thread/thread-panel-part.ts`) keeps its own width and
 * reports moves. A panel page (`DocumentColumn`, below) draws it for every page that carries the shared
 * `documentColumnClass` marker: it applies `web.documentWidth` for the panel's kind, keeps a dragged width in the
 * panel's own URL state (two panels of one kind differ, plugin rule 7), and a double-click goes back to the setting.
 */

const styles = {
  // A page's strip: where the column's left edge is, between the panel's edges. A phone and a narrow pane fill their
  // width, so there is nothing to drag there.
  page: css.class({
    position: 'absolute',
    // `placeHandle` moves it below the panel's header.
    top: '12px',
    bottom: '12px',
    width: '24px',
    zIndex: 1,
    phone: { display: 'none' },
    paneCompact: { display: 'none' },
  }),
}

/** A panel page's width in the address bar: the plugin name it rides under, and the field. */
const DocumentWidthUrl = PanelUrl.make({ plugin: 'web', fields: { width: Schema.NumberFromString }, defaults: { width: 0 } })

/** The width one panel's page was dragged to (`p.web.<panel>.width`), or `null` when it follows the setting. */
export const documentWidthOverride = (options: { readonly instance: string; readonly search: string }): number | null => {
  const width = DocumentWidthUrl.decode({ instance: options.instance, search: options.search }).width
  return width > 0 ? DocumentWidth.clamp(width) : null
}

/** The address-bar patch writing one panel's width; `0` (how `PanelUrl` spells a default) removes it. */
export const documentWidthPatch = (options: { readonly instance: string; readonly width: number | null }) =>
  DocumentWidthUrl.patch({ instance: options.instance, values: { width: options.width ?? 0 } })

const DocumentColumnProps = Schema.Struct({ panel: Schema.String, kind: Schema.String })
const DocumentColumnMessage = UiSchema.TaggedEnum({
  Resized: { width: Schema.NullOr(Schema.Number) },
  /** A page column appeared under this panel: its own default width, measured before the handle set one. */
  Measured: { fallback: Schema.Number },
  /** The panel's own width, as its track measured it: the widest the page may be dragged to. */
  Tracked: { room: Schema.Number },
  /** The address bar moved (Back or Forward): this panel's own width is what it names now. */
  ReceivedUrl: { override: Schema.NullOr(Schema.Number) },
  /** `web.documentWidth` for this panel's kind. */
  ReceivedSetting: { setting: Schema.NullOr(Schema.Number) },
})
const DocumentColumnModel = Schema.Struct({
  /** The panel's page was found (an island's chunk may still be loading when this draws). */
  usable: Schema.Boolean,
  /** The page's own default width, measured from the page class. */
  fallback: Schema.NullOr(Schema.Number),
  /** The panel's own width: its track's measurement, the widest a drag may reach (`null`: not measured yet). */
  room: Schema.NullOr(Schema.Number),
  /** The width this panel was dragged to, from its own URL parameter. */
  override: Schema.NullOr(Schema.Number),
  /** The width `web.documentWidth` gives this panel's kind. */
  setting: Schema.NullOr(Schema.Number),
})

/** A page whose class default cannot be read: the panel page's own default. */
const defaultPageWidth = 1200

/** The widest a page may be made: the panel's own width once measured, its ceiling before that (never under the minimum). */
const widestOf = (room: number | null) => Math.max(DocumentWidth.min, room ?? DocumentWidth.max)

/** The dock body a panel page is drawn in: the handle's positioning box and the scroll container. */
const hostOf = (node: HTMLElement): HTMLElement | null => {
  const host = node.closest('[data-wb-body]')
  return host instanceof HTMLElement ? host : null
}

const columnOf = (node: HTMLElement): HTMLElement | null => {
  const host = hostOf(node)
  if (host === null) return null
  // The view's own page first (it keeps the width its class gives it), else the shell's column around a view that
  // brought none (`PanelKind.pageColumn`): a panel with no page class still gets one, with no wiring of its own.
  const column = host.querySelector(`.${documentColumnClass}`) ?? host.querySelector(`[${documentColumnFallback}]`)
  return column instanceof HTMLElement ? column : null
}

/** The width the page carries, while the handle has one written on it (not a class default to measure). */
const appliedWidthKey = 'notreDocumentWidth'

/** The page's own default width, read from its class before the handle wrote one on it. */
const measureColumn = (column: HTMLElement): number => {
  const applied = column.dataset[appliedWidthKey]
  if (applied !== undefined) column.style.removeProperty('max-width')
  const maxWidth = Number.parseFloat(getComputedStyle(column).maxWidth)
  if (applied !== undefined) column.style.maxWidth = `${applied}px`
  return Number.isFinite(maxWidth) && maxWidth > 0 ? Math.round(maxWidth) : defaultPageWidth
}

/** What the strip keeps free at the pane's top and bottom. */
const stripInset = 12

/**
 * Puts the handle strip just outside the page's left edge, wherever the page's column starts, and below the panel's
 * header: the header's grip sits in that same inset and drags the panel. The header stays at the pane's top while the
 * page scrolls, so the strip follows the scroll with it. A sidebar hides the header; the strip starts at the top there.
 */
const placeHandle = (node: HTMLElement, column: HTMLElement): void => {
  const host = hostOf(node)
  if (host === null) return
  const page = column.getBoundingClientRect()
  const wrapper = host.getBoundingClientRect()
  const header = host.querySelector('[data-panel-header]')?.getBoundingClientRect()
  const start = header === undefined || header.height === 0 ? stripInset : Math.max(stripInset, Math.round(header.bottom - wrapper.top))
  node.style.left = `${Math.max(0, Math.round(page.left - wrapper.left) - 24)}px`
  node.style.top = `${host.scrollTop + start}px`
  node.style.bottom = `${stripInset - host.scrollTop}px`
}

/** Writes the page's width on it (the class default holds when there is none to write). */
const paintColumn = (column: HTMLElement, width: number | null): void => {
  if (width === null) {
    column.style.removeProperty('max-width')
    delete column.dataset[appliedWidthKey]
    return
  }
  column.style.maxWidth = `${width}px`
  column.dataset[appliedWidthKey] = String(width)
}

/**
 * The one mount of a panel page's handle: finds the page (now, or once its lazy island drew it, and again after a retarget),
 * measures its own default, and writes the width the setting and the panel's drag ask for on it.
 */
const DocumentColumnMount = Mount.makeStream('DocumentColumnWidth', { args: { width: Schema.NullOr(Schema.Number) } }, (node: HTMLElement, args, changes) =>
  Stream.callback<typeof DocumentColumnMessage.Type>(queue =>
    Effect.gen(function* () {
      // The mount runs before the component's own node is inserted in the page: wait for it, then find the panel's host.
      while (!node.isConnected) yield* Effect.yieldNow
      const host = hostOf(node)
      if (host === null) return yield* Effect.never
      let width = args.width
      let seen: HTMLElement | null = null
      let room: number | null = null
      /** The panel's own width: the track the page's column centres in, which bounds how wide a drag may go. */
      const measureRoom = (column: HTMLElement) => {
        const measured = Math.round((column.parentElement ?? host).getBoundingClientRect().width)
        if (measured <= 0 || measured === room) return
        room = measured
        Queue.offerUnsafe(queue, DocumentColumnMessage.Tracked({ room: measured }))
      }
      const check = () => {
        const column = columnOf(node)
        if (column === null) return
        // The shell's own column only holds a page whose view brought none: over a view that brought its own page it
        // must not cap the width the handle writes on that page (a page wider than the column would stay clipped).
        const fallback = host.querySelector(`[${documentColumnFallback}]`)
        if (fallback instanceof HTMLElement) fallback.style.maxWidth = column === fallback ? '' : 'none'
        // A page that just appeared has its own default still: measuring it before the width is written keeps a reset
        // going back to the class's width, not to the last drag.
        if (column !== seen) {
          seen = column
          // The column the page centres in: for a page beside another one (Settings' section) that is not the panel.
          column.parentElement?.setAttribute('data-document-column-track', '')
          Queue.offerUnsafe(queue, DocumentColumnMessage.Measured({ fallback: measureColumn(column) }))
        }
        measureRoom(column)
        paintColumn(column, width)
        placeHandle(node, column)
      }
      check()
      const observer = new MutationObserver(check)
      observer.observe(host, { childList: true, subtree: true })
      // A splitter drag or a window resize moves the dock's width: the room a drag may reach follows the panel.
      const resized = typeof ResizeObserver === 'undefined' ? null : new ResizeObserver(check)
      resized?.observe(host)
      const onScroll = () => {
        if (seen !== null) placeHandle(node, seen)
      }
      yield* Effect.acquireRelease(
        Effect.sync(() => host.addEventListener('scroll', onScroll, { passive: true })),
        () => Effect.sync(() => host.removeEventListener('scroll', onScroll)),
      )
      yield* Effect.acquireRelease(
        Effect.sync(() => observer),
        found => Effect.sync(() => found.disconnect()),
      )
      yield* Effect.acquireRelease(
        Effect.sync(() => resized),
        found => Effect.sync(() => found?.disconnect()),
      )
      yield* changes.pipe(
        Stream.drop(1),
        Stream.runForEach(next =>
          Effect.sync(() => {
            width = next.width
            check()
          }),
        ),
      )
      return yield* Effect.never
    }),
  ),
)

/** Writes the panel's own width to the address bar (a default removes it). */
const WriteWidth = Command.make('DocumentColumnWidth', { args: { panel: Schema.String, width: Schema.NullOr(Schema.Number) } }, ({ panel, width }) =>
  Effect.sync(() => PageUrl.write(documentWidthPatch({ instance: panel, width }))).pipe(Effect.as(Component.noop)),
)

/**
 * One panel page's width: the marker's page under the dock body, the setting for this panel's kind, and the width this
 * panel was dragged to. The shell draws it beside every panel body's own content; a panel with no page (a terminal, a
 * thread) finds no marker and shows no handle.
 */
const DocumentColumnDef = Html.component({
  name: 'DocumentColumn',
  props: DocumentColumnProps,
  model: DocumentColumnModel,
  message: DocumentColumnMessage,
})

export const DocumentColumn = DocumentColumnDef.make({
  init: $ =>
    $.set({
      usable: false,
      fallback: null,
      room: null,
      setting: null,
      override: documentWidthOverride({ instance: $.props.panel, search: PageUrl.search() }),
    }),
  subscriptions: $ => [
    Subscription.make('document-width-url', true, () =>
      PageUrl.changes.pipe(
        Stream.map(() => DocumentColumnMessage.ReceivedUrl({ override: documentWidthOverride({ instance: $.props.panel, search: PageUrl.search() }) })),
      ),
    ),
    // The setting is the page's default: followed here, so the shell page carries no map of widths.
    Subscription.make('document-width-setting', $.props.kind, kind =>
      Stream.unwrap(
        Effect.map(Effect.serviceOption(KernelClient), found =>
          Option.match(found, {
            onNone: () => Stream.empty,
            onSome: client =>
              followWebSettings([DocumentWidth.key]).pipe(
                Stream.provideService(KernelClient, client),
                Stream.map(([value]) => DocumentColumnMessage.ReceivedSetting({ setting: DocumentWidth.settingOf(value, kind) })),
              ),
          }),
        ),
      ),
    ),
  ],
  update: {
    Resized: ($, { width }) => {
      const widest = widestOf($.model.room)
      const override = width === null ? null : DocumentWidth.clamp(width, widest)
      return $.evolve({ override }).run(WriteWidth.make({ panel: $.props.panel, width: override }))
    },
    Measured: ($, { fallback }) => $.evolve({ usable: true, fallback }),
    Tracked: ($, { room }) => $.evolve({ room }),
    ReceivedUrl: ($, { override }) => $.evolve({ override }),
    ReceivedSetting: ($, { setting }) => $.evolve({ setting }),
  },
  view: (h, model) => {
    const widest = widestOf(model.room)
    const chosen = DocumentWidth.effective({ setting: model.setting, override: model.override, fallback: model.fallback })
    const width = chosen === null ? null : DocumentWidth.clamp(chosen, widest)
    const active = model.usable && width !== null
    return h.div
      .class(styles.page)
      .attr('data-part', 'document-column-handle-host')
      .onMount(DocumentColumnMount({ width }))
      .children(
        active &&
          ColumnHandle(h, {
            props: {
              id: `document-column-handle-${h.props.panel}`,
              width,
              min: DocumentWidth.min,
              max: widest,
              scope: '[data-wb-body]',
              track: '[data-document-column-track]',
              anchor: 'centre',
              label: 'Panel width',
              tip: 'Drag to widen or narrow this panel; double-click to reset it',
            },
            onEmit: event => DocumentColumnMessage.Resized({ width: event.width }),
          }),
      )
  },
})
