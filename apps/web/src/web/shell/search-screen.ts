import { SearchPin } from '@notrecode/runtime-contracts/search-pin'
import { SearchPinMove } from '../views/search-pins.ts'
import { Mount, UiSchema } from '@effect/ui'
import { Html } from '@effect/ui/html'
import { Dialog } from '@effect/ui-kit'
import { Effect, Match, Queue, Schema, Stream } from 'effect'
import { css } from '@notrecode/design/css'
import { HintActions } from '@notrecode/web-plugin/hint-actions'
import { PaletteCommand } from '@notrecode/web-plugin/palette-command'
import { PanelParts } from '@notrecode/web-plugin/panel'
import type { makeLayoutView } from '@notrecode/docklayout/ui/view'
import { Rails } from '@notrecode/runtime-contracts/layout'
import { PaletteContext, PaletteState } from '../views/palette.ts'
import { searchChips } from '../views/search-chips.ts'
import { PaletteChild } from './children.ts'
import { RailFolderIcons } from './rail-folder-icons.ts'
import { LayoutMessage, LayoutModel } from './shell-model.ts'
import type { ShellBodyRequirements } from './shell-layout.ts'

/**
 * The phone's Search screen (`web.searchOpensIn: 'screen'`): one screen in the work area above the phone's bar, as
 * Slack's and Linear's search screens put the field under the thumb and leave the bar reachable. With an empty field it
 * shows the rail's views as tiles, drawn by docklayout's own `phone-more` part, in one scrolling list, with category
 * chips by the field that follow the scroll and scroll their group to the top when tapped, and last the app's own rows
 * (Settings, theme, pairing) and the status items, which the phone draws nowhere else; a typed field hands over to
 * the existing palette body (`screen: true`), which replaces the tiles with its results. For one hand, those grow up
 * from the field: the best one is a large card right over the scope chips. Its own chunk, loaded on the first open like
 * the palette body.
 */

const Badge = Schema.Struct({ count: Schema.Int, tone: Schema.Literals(['accent', 'danger', 'success']) })

const SearchScreenProps = Schema.Struct({
  /** The layout's model: the tiles, the panel titles and the open tile sheet it carries. */
  panels: LayoutModel,
  /** The rail's tile groups (`railTileCategories`), in their one declared order. */
  categories: Schema.Array(Schema.Struct({ id: Schema.String, label: Schema.String })),
  /** The palette's seed: opening the screen reseeds its body as the palette sheet does. */
  palette: PaletteState,
  context: PaletteContext,
  needsReload: Schema.Boolean,
  pluginsLoaded: Schema.Boolean,
  registryHeld: Schema.Boolean,
  focusedThreadId: Schema.String,
  newTab: Schema.Boolean,
  /** Each kind's count pill, for the tiles that show one. */
  badges: Schema.Record(Schema.String, Badge),
  /** Each panel's live title, for the tiles that show one. */
  titles: Schema.Record(Schema.String, Schema.String),
})
type SearchScreenProps = typeof SearchScreenProps.Type

const SearchScreenModel = Schema.Struct({
  /** The group in view, whose chip is current (`aria-current="true"`). */
  current: Schema.String,
  /** The tile groups the layout drew, in their order: only these get a chip. */
  groups: Schema.Array(Schema.String),
  /** The group a tapped chip asked to scroll to, with the tap's count so tapping it twice scrolls twice. */
  scrollTo: Schema.String,
  tick: Schema.Number,
})
type SearchScreenModel = typeof SearchScreenModel.Type

const SearchScreenMessage = UiSchema.TaggedEnum({
  CategoryTapped: { category: Schema.String },
  Scrolled: { current: Schema.String, groups: Schema.Array(Schema.String) },
  Closed: {},
  PaletteRan: { command: PaletteCommand },
  PalettePreviewed: { command: PaletteCommand },
  PaletteUnpreviewed: { command: PaletteCommand },
  PaletteRowPinned: { pin: SearchPin, pinned: Schema.Boolean },
  PaletteRowMoved: { move: SearchPinMove },
  PalettePinned: { kind: Schema.String, pinned: Schema.Boolean },
  LayoutMessage: { message: LayoutMessage },
  CloseSheet: {},
})
type SearchScreenMessage = typeof SearchScreenMessage.Type

const SearchScreenEvents = UiSchema.TaggedEnum({
  Ran: { command: PaletteCommand },
  Closed: {},
  Previewed: { command: PaletteCommand },
  Unpreviewed: { command: PaletteCommand },
  RowPinned: { pin: SearchPin, pinned: Schema.Boolean },
  RowMoved: { move: SearchPinMove },
  Layout: { message: LayoutMessage },
})

interface ScrollReport {
  readonly current: string
  readonly groups: ReadonlyArray<string>
}

/**
 * Follows the tile list's scroll: reports the groups drawn and the one in view, and scrolls the group a tapped chip
 * names to the top. A scroll listener plus a mutation observer, never a timer; a reduced-motion preference jumps.
 */
const SearchScroll = Mount.makeStream('SearchScroll', { args: { scrollTo: Schema.String, tick: Schema.Number } }, (node: HTMLElement, _args, changes) =>
  Stream.mergeEffect(
    Stream.callback<ScrollReport>(queue =>
      Effect.gen(function* () {
        while (!node.isConnected) yield* Effect.yieldNow
        const groupsOf = () => [...node.querySelectorAll<HTMLElement>('[data-wb-tile-group]')]
        const read = () => {
          const elements = groupsOf()
          const groups = elements.flatMap(group => {
            const id = group.getAttribute('data-wb-tile-group')
            return id === null || id === '' ? [] : [id]
          })
          const line = node.scrollTop + 4
          let current = groups[0] ?? ''
          let matchedTop = Number.NEGATIVE_INFINITY
          for (const group of elements) {
            const id = group.getAttribute('data-wb-tile-group')
            if (id === null || id === '') continue
            if (group.offsetTop <= line && (matchedTop === Number.NEGATIVE_INFINITY || group.offsetTop > matchedTop)) {
              current = id
              matchedTop = group.offsetTop
            }
          }
          const maxTop = node.scrollHeight - node.clientHeight
          if (maxTop > 0 && node.scrollTop >= maxTop - 2) {
            const last = elements.at(-1)?.getAttribute('data-wb-tile-group')
            if (last !== null && last !== undefined && last !== '') current = last
          }
          Queue.offerUnsafe(queue, { current, groups })
        }
        const observer = new MutationObserver(read)
        yield* Effect.acquireRelease(
          Effect.sync(() => {
            node.addEventListener('scroll', read, { passive: true })
            observer.observe(node, { childList: true, subtree: true })
            read()
          }),
          () =>
            Effect.sync(() => {
              node.removeEventListener('scroll', read)
              observer.disconnect()
            }),
        )
        return yield* Effect.never
      }),
    ),
    Stream.runForEach(changes, ({ scrollTo }) =>
      Effect.sync(() => {
        if (scrollTo === '') return
        const target = [...node.querySelectorAll<HTMLElement>('[data-wb-tile-group]')].find(group => group.getAttribute('data-wb-tile-group') === scrollTo)
        if (target === undefined) return
        const reduce = globalThis.matchMedia?.('(prefers-reduced-motion: reduce)').matches === true
        const behavior: ScrollBehavior = reduce ? 'auto' : 'smooth'
        const top = target.offsetTop
        if (typeof node.scrollTo === 'function') node.scrollTo({ top, behavior })
        else node.scrollTop = top
      }),
    ),
  ),
)

const styles = {
  // The screen lies over the work area's grid row, out of the flow: in it, the work area would move to a row of its own.
  // Its box is that grid area, so the phone's bar keeps its row and stays pressable. The kit draws an in-place dialog
  // with `position: static` on the element, so the box is this one and the dialog fills it.
  host: css.class({
    position: 'absolute',
    inset: 0,
    gridRow: '1 / 2',
    gridColumn: '1 / 2',
    display: 'flex',
    flexDirection: 'column',
    // Over a page's own sticky parts (a list's search, a composer), under the corner button's fan.
    zIndex: 10,
    // Over an open thread the folding bar draws 24 px above its own row (`phone-nav.ts`, `data-phone-bar-over`): the
    // screen ends where the open bar starts, and takes the room back while the bar is folded or aside for the keyboard.
    'body:has(#phone-nav[data-phone-bar-over]:not([data-hidden])):is([data-keyboard-down] *, :not(:has(#search-screen :is(textarea, input:not([type="checkbox"], [type="radio"]), [contenteditable]:not([contenteditable="false"])):focus))) &':
      { bottom: '24px' },
  }),
  frame: css.class({
    flex: 1,
    display: 'flex',
    flexDirection: 'column',
    minWidth: 0,
    minHeight: 0,
  }),
  screen: css.class({
    display: 'flex',
    flexDirection: 'column',
    flex: 1,
    width: '100%',
    height: '100%',
    minWidth: 0,
    minHeight: 0,
    overflow: 'hidden',
    backgroundColor: 'bg',
    color: 'fg',
  }),
  inner: css.class({ display: 'flex', flexDirection: 'column', flex: 1, minHeight: 0, minWidth: 0 }),
  tilesSlot: css.class({ display: 'flex', flexDirection: 'column', flex: 1, minHeight: 0, minWidth: 0 }),
  tileScroll: css.class({
    position: 'relative',
    flex: 1,
    minHeight: 0,
    minWidth: 0,
    overflowY: 'auto',
    overflowX: 'hidden',
    overscrollBehavior: 'contain',
    paddingBottom: 2,
    // The last row fades over 16 px into the ground above the search field instead of being cut.
    maskImage: 'linear-gradient(to bottom, black calc(100% - 16px), transparent)',
  }),
  loading: css.class({ margin: 0, padding: 2, color: 'fg-muted', fontSize: 'sm' }),
}

const SearchScreenDef = Html.component({
  name: 'SearchScreen',
  props: SearchScreenProps,
  model: SearchScreenModel,
  message: SearchScreenMessage,
  events: SearchScreenEvents,
  // The shell draws both: the project bubbles over the tiles (`shell.rail-projects`), the app's own rows and the status
  // items under the last group (`shell.rail-foot`, the status bar).
  slots: ['projects', 'app'],
})

const sameGroups = (left: ReadonlyArray<string>, right: ReadonlyArray<string>) =>
  left.length === right.length && left.every((group, index) => group === right[index])

/**
 * Builds the lazy Search screen over the shell's own layout view: the tiles are docklayout's `phone-more` part, drawn
 * with the panels' kinds and titles, and the palette body is the palette's own child.
 */
export const makeSearchScreen = (inputs: { readonly layoutView: ReturnType<typeof makeLayoutView<ShellBodyRequirements>> }) =>
  SearchScreenDef.make({
    init: () => ({ current: '', groups: [], scrollTo: '', tick: 0 }),
    update: {
      CategoryTapped: ($, { category }) => $.evolve({ scrollTo: category, tick: $.model.tick + 1 }),
      Scrolled: ($, { current, groups }) => (current === $.model.current && sameGroups(groups, $.model.groups) ? $ : $.evolve({ current, groups })),
      Closed: $ => $.emit(SearchScreenEvents.Closed()),
      PaletteRan: ($, { command }) => $.emit(SearchScreenEvents.Ran({ command })),
      PalettePreviewed: ($, { command }) => $.emit(SearchScreenEvents.Previewed({ command })),
      PaletteUnpreviewed: ($, { command }) => $.emit(SearchScreenEvents.Unpreviewed({ command })),
      PaletteRowPinned: ($, { pin, pinned }) => $.emit(SearchScreenEvents.RowPinned({ pin, pinned })),
      PaletteRowMoved: ($, { move }) => $.emit(SearchScreenEvents.RowMoved({ move })),
      PalettePinned: ($, { kind, pinned }) => $.emit(SearchScreenEvents.Layout({ message: LayoutMessage.PinnedView({ kind, pinned }) })),
      LayoutMessage: ($, { message }) =>
        message._tag === 'OpenedPanel' || message._tag === 'ActivatedTab'
          ? $.emit(SearchScreenEvents.Layout({ message })).emit(SearchScreenEvents.Closed())
          : $.emit(SearchScreenEvents.Layout({ message })),
      CloseSheet: $ => $.emit(SearchScreenEvents.Layout({ message: LayoutMessage.ToggledMenu({ menu: null }) })),
    },
    view: (h, model) => {
      const props = h.props
      const pinnedKinds = [...new Set(Object.values(props.panels.layout.panels).map(panel => panel.kind))].filter(
        kind => Rails.pinnedPanel(props.panels.layout, kind) !== undefined,
      )
      const tileSheetOpen = props.panels.menu?.startsWith('tile:') === true
      const chips = props.categories.filter(entry => model.groups.includes(entry.id))
      const tiles = h.div
        .key('search-tiles')
        .class(styles.tilesSlot)
        .attr('data-search-tiles', '')
        // The tile's own sheet answers Escape first; anywhere else on the tiles, Escape closes the screen.
        .on('keydown', ({ key }) => (key !== 'Escape' ? undefined : tileSheetOpen ? SearchScreenMessage.CloseSheet() : SearchScreenMessage.Closed()), {
          preventDefault: true,
        })
        .children(
          h.div
            .class(styles.tileScroll)
            .attr('data-search-tiles-scroll', '')
            .onMount(
              SearchScroll({ scrollTo: model.scrollTo, tick: model.tick }).pipe(
                Mount.map(report => SearchScreenMessage.Scrolled({ current: report.current, groups: [...report.groups] })),
              ),
            )
            .children(
              h.slots.projects,
              inputs.layoutView(h, props.panels, {
                part: 'phone-more',
                wrap: message => SearchScreenMessage.LayoutMessage({ message }),
                tiles: { search: false },
                registryReady: props.pluginsLoaded,
                registryHeld: props.registryHeld,
                panelTitle: panel => props.titles[panel.id],
                badge: panel => props.badges[panel.kind],
                folderIcons: RailFolderIcons.all,
                newTab: props.newTab,
                focusedThreadId: props.focusedThreadId,
              }),
              h.slots.app,
            ),
          chips.length > 0 &&
            h.div
              .class(searchChips.row)
              .attr('role', 'group')
              .attr('aria-label', 'Categories')
              .children(
                ...chips.map(entry =>
                  h.button
                    .key(entry.id)
                    .attr('type', 'button')
                    .attr('data-search-category', entry.id)
                    .attr('aria-current', model.current === entry.id ? 'true' : undefined)
                    .class(searchChips.chip)
                    .on('click', SearchScreenMessage.CategoryTapped({ category: entry.id }))
                    .children(entry.label),
                ),
              ),
        )
      return Dialog(h, {
        key: 'search-screen-dialog',
        props: {
          open: true,
          id: 'search-screen-frame',
          triggerId: 'phone-nav-search',
          modal: false,
          topLayer: false,
          disablePointerDismissal: true,
        },
        onEmit: {
          RequestedOpen: () => undefined,
          RequestedClose: () => SearchScreenMessage.Closed(),
          Settled: () => undefined,
        },
        view: dialog =>
          h.div
            .class(styles.host)
            .attr('data-search-screen', '')
            .children(
              dialog.portal(h.dialog.class(styles.frame).attr('role', 'presentation'))?.children(
                dialog
                  .popup(h.div.class(styles.screen).attr('role', 'dialog').attr('aria-label', 'Search').attr('tabindex', '-1').attr('autofocus', ''))
                  .children(
                    h.div
                      .class(styles.inner)
                      .attr('id', 'search-screen')
                      .children(
                        PaletteChild(h, {
                          key: `search-screen:${props.palette.revision}`,
                          props: {
                            query: props.palette.query,
                            tool: props.palette.tool,
                            error: props.palette.error,
                            context: props.context,
                            object: props.palette.object,
                            objectOnly: props.palette.objectOnly,
                            sheet: false,
                            screen: true,
                            needsReload: props.needsReload,
                            capture: props.palette.capture,
                            pinnedKinds,
                            tileSheetOpen,
                          },
                          slots: { tiles },
                          onEmit: event =>
                            Match.valueTags(event, {
                              Ran: event => SearchScreenMessage.PaletteRan({ command: event.command }),
                              Closed: () => SearchScreenMessage.Closed(),
                              Previewed: event => SearchScreenMessage.PalettePreviewed({ command: event.command }),
                              Unpreviewed: event => SearchScreenMessage.PaletteUnpreviewed({ command: event.command }),
                              RowPinned: event => SearchScreenMessage.PaletteRowPinned({ pin: event.pin, pinned: event.pinned }),
                              RowMoved: event => SearchScreenMessage.PaletteRowMoved({ move: event.move }),
                              Pinned: event => SearchScreenMessage.PalettePinned({ kind: event.kind, pinned: event.pinned }),
                            }),
                          fallback: result =>
                            result._tag === 'Failure'
                              ? h.p.attr('role', 'status').class(styles.loading).children('The search page could not load. ', HintActions.retry(h))
                              : PanelParts.loading(h, { label: 'Reading the search…', rows: 4 })
                                  .attr('id', 'palette-body-loading')
                                  .attr('data-search-screen-loading', ''),
                        }),
                      ),
                  ),
              ),
            ),
      })
    },
  })
