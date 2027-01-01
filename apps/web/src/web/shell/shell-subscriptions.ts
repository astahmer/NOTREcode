import { Subscription } from '@effect/ui'
import type { DialogHost } from '@notrecode/ui-control/dialog'
import { kernelStore } from '@notrecode/docklayout'
import { builtinLayoutPresets, decodeLayoutPresets, Layouts, layoutPresetDocument } from '@notrecode/runtime-contracts/layout'
import {
  builtinKeymapPresets,
  decodeKeymapActive,
  decodeKeymapBindings,
  decodeKeymapPresets,
  keymapEntryFor,
  type KeymapBinding,
  resolveKeymap,
} from '@notrecode/runtime-contracts/keymap'
import { LayoutMessage } from '@notrecode/docklayout/ui/model'
import { PageParts, pageCode } from '@notrecode/web-plugin/page-part'
import { loadChunk } from '@notrecode/web-plugin/chunk-load'
import {
  focusedDraftProjectAttribute,
  focusedThreadAttribute,
  followingAttribute,
  followingSharedAttribute,
  layoutAppsAttribute,
  layoutProjectsAttribute,
  layoutProjectScopeAttribute,
  phoneNavAttribute,
  scopedProjectAttribute,
  shownPanelKindsAttribute,
} from '@notrecode/web-plugin/page-focus'
import { HintActions } from '@notrecode/web-plugin/hint-actions'
import { pageLayout } from '@notrecode/web-plugin/page-sources'
import { pageShown, PageVisibility } from '@notrecode/web-plugin/visibility'
import { viewer } from '@notrecode/web-plugin/viewer'
import { threadOrderChannel, threadPinsChannel } from '@notrecode/web-plugin/shell-channel'
import { Clock, Duration, Effect, Option, Queue, Schema, Stream } from 'effect'
import { BuildSkew } from '../build-skew.ts'
import { retriedPluginUi } from './plugin-ui-retry.ts'
import { serveHot } from '@notrecode/runtime-contracts/serve-restart'
import { describeError } from '../errors.ts'
import { installEvents } from '../install.ts'
import { composerRequests } from '@notrecode/web-plugin/composer-requests'
import { commandPresses } from '@notrecode/web-plugin/command-presses'
import { isToastUndoKey, toasts } from '@notrecode/web-plugin/toast'
import { runAsks } from '@notrecode/web-plugin/shell-channel'
import { WaitingLine } from '@notrecode/web-plugin/waiting-line'
import { KernelClient } from '../kernel-client.ts'
import { PageUrl, type UrlStash } from '../url-state.ts'
import { loadPaletteTools } from '../views/palette-tools.ts'
import { followWebSettings } from '../web-settings.ts'
import { ChromeParts } from './chrome-parts.ts'
import { BrowserDevice } from '@notrecode/web-plugin/browser-device'
import { PanelBadgeCounts } from './panel-badges.ts'
import { Regions } from './regions.ts'
import { ShellLayout, type ShellRegistry, shellKinds } from './shell-layout.ts'
import { slotRegions } from './slot-regions.ts'
import { ownsAltArrows } from './alt-arrows.ts'
import { editable, sequenceIdle, sequenceKeys, sequenceStep } from './key-sequence.ts'
import { WebKeys } from '../ui-control/key-bindings.ts'
import { webKeyContext, webKeyTargetContext } from './key-context.ts'
import { composerSeat } from '@notrecode/web-plugin/composer-route'
import { changeSignals } from '@notrecode/web-plugin/change-signals'
import { RegionLayout, ShellMessage, type ShellMessages, type ShellModel } from './shell-model.ts'
import { ShellToast } from './shell-toast.ts'
import { type Place, ShellRead } from './shell-read.ts'
import type { ShellActions, ShellUpdate } from './shell-update.ts'
import { sideChatLabel } from './side-chat-state.ts'
import { loadSideThreads } from './side-threads.ts'
import { TabMenu } from './tab-menu.ts'
import { ThemeMessage, ThemePart } from './theme-part.ts'
import { ThreadPanelPart } from '@notrecode/threads/web/thread-panel-part'
import { PaletteChild } from './children.ts'
import { boundOf, isCommandQuickAction } from './quick-actions.ts'
import { SearchPins } from '../views/search-pins.ts'
import { decodePhoneBar, PhonePlaces, resolvePhonePlaces } from './phone-places.ts'

/** The names the server gave these side chats (`ShellRead.unnamedSides`), without one that still has none. */
const sideChatNames = (unnamed: string) =>
  Stream.fromIterable(unnamed.split(',').map(each => each.slice(0, each.lastIndexOf('@')))).pipe(
    Stream.mapEffect(threadId =>
      Effect.gen(function* () {
        const client = yield* KernelClient
        const threads = yield* pageCode(loadSideThreads)

        return { threadId, title: yield* threads.titleOf({ client, threadId }) }
      }),
    ),
    Stream.filter(named => named.title !== '' && named.title !== sideChatLabel),
    Stream.map(named => ShellMessage.NamedSideChat(named)),
  )

/**
 * The newest threads' titles. Their code (the feed's ordering, the guesses drawn over it) is fetched beside the connection,
 * not with the page: nothing it draws is there before the server answered.
 */
const threadTitles = Stream.unwrap(pageCode(() => import('./thread-titles.ts')).pipe(Effect.map(chunk => chunk.threadListChanges)))

/** The setting a route lives in (`models.route.set` writes a thread's, or what new threads start on). */
const routeSetting = 'agent-loop.modelRoute'

// A background outage was never on screen. Give the socket a fresh grace period when the tab returns.
export const offlineGrace = PageVisibility.follow(Stream.fromEffect(Effect.as(Effect.sleep('2 seconds'), ShellMessage.OfflineLasted())))

// A long absence leaves up to six seconds before the next attempt, longer than the grace: whoever comes back does not wait it out.
const dialOnReturn = pageShown.pipe(
  Stream.mapEffect(() => KernelClient.use(client => client.retryNow)),
  Stream.drain,
)

const connectionClock = Stream.tick('1 second').pipe(Stream.mapEffect(() => Effect.map(Clock.currentTimeMillis, now => ShellMessage.ConnectionTicked({ now }))))

/**
 * The Effect UI shell root's Subscriptions (`main.ts`'s `ownSubscriptions` and its children's): each Foldkit entry's
 * dependencies flattened to primitives, so a change restarts the stream as Foldkit's dependency change did.
 */

/**
 * Writes the place the page shows to the address bar. A place the person opens, closes or switches to is one history
 * entry, so Back returns to the view they were on. A step the browser took (Back, Forward, a link), which the page only
 * catches up with, and closing Settings, which drops its parameter where it stands, are not a step of their own: the
 * address bar still names the place the page came from when the person moved, and already names the place the page is
 * going to when the browser did. The first write replaces the URL the page booted on.
 *
 * A browser step the page has not followed yet writes nothing: the place the page shows is the one before, and writing
 * it would put that place over the entry the browser is on. Not followed yet means the address bar is not the URL the
 * page last followed (two quick Backs, or Back and a quick Forward, which returns the address bar to the place last
 * written), or the page still shows the place it last wrote (the thread it lands on is still loading into the panel).
 * The writer answers whether the address bar now names the place it was given.
 */
const movedFrom = (place: Place, from: Place) =>
  place.thread !== from.thread || place.panel !== from.panel || place.view !== from.view || place.settings !== from.settings

/**
 * The views on screen and the ones a layout can hide (`PageUrl.scope`): a view's own parameters leave the address bar
 * with it and come back when it shows again, so a link never carries the Settings filter of a tab nobody sees.
 */
export interface PlaceScope {
  readonly awaitingLayout?: boolean
  readonly owners: ReadonlyArray<string>
  readonly showing: ReadonlyArray<string>
}

/** The patch turning `from` into `to`: every name `to` drops is `null`, every value it carries is set. */
const patchBetween = (from: string, to: string) => {
  const target = new URLSearchParams(to)
  return Object.fromEntries([...[...new URLSearchParams(from).keys()].filter(name => !target.has(name)).map(name => [name, null] as const), ...target])
}

export const makePlaceWriter = () => {
  const booted = PageUrl.read()
  let written: Place = { thread: booted.thread, panel: booted.panel, view: booted.view, settings: booted.settings }
  let wrote = false
  let awaitingLayout = false
  let writtenStep = 0
  let stash: UrlStash = {}
  return (state: Place, followed: ShellModel['followed'], scope: PlaceScope = { owners: [], showing: [] }): boolean => {
    const browserMoved = movedFrom(PageUrl.read(), written)
    if (wrote && browserMoved && (!movedFrom(state, written) || followed.search !== PageUrl.search())) return false
    // Back and a quick Forward: the page follows the first step while the address bar already names the second.
    if (wrote && followed.step !== writtenStep && movedFrom(PageUrl.decode(followed.search), PageUrl.read())) return false
    const threadMoved = state.thread !== written.thread
    const placeMoved = threadMoved || state.panel !== written.panel
    const settingsDropped = state.settings === '' && written.settings !== ''
    // The store can name a different tab for the thread already on screen. Only its first answer
    // refines the current entry. Switching between two copies of a thread still creates a visit.
    const restoredThread =
      awaitingLayout &&
      !scope.awaitingLayout &&
      !threadMoved &&
      state.thread !== '' &&
      state.view === shellKinds.thread &&
      written.view === state.view &&
      state.settings === written.settings
    awaitingLayout = scope.awaitingLayout === true
    const mode = !wrote || browserMoved || restoredThread || !movedFrom(state, written) || (settingsDropped && !placeMoved) ? 'replace' : 'push'
    wrote = true
    writtenStep = followed.step
    written = { thread: state.thread, panel: state.panel, view: state.view, settings: state.settings }
    const current = PageUrl.search()
    // A replay's playhead names a marker of the thread it was on: another thread starts live.
    const left = threadMoved ? PageUrl.patch(current, { at: null }) : current
    const placed = PageUrl.patch(left, {
      thread: state.thread === '' ? null : state.thread,
      panel: state.panel === '' ? null : state.panel,
      view: state.view === '' ? null : state.view,
      settings: state.settings === '' ? null : state.settings,
    })
    const scoped = PageUrl.scope({ search: placed, owners: scope.owners, showing: scope.showing, stash })
    stash = scoped.stash
    PageUrl.write(patchBetween(current, scoped.search), mode)
    // A view drawn again read the address bar before its parameters came back: it reads them now.
    const before = new URLSearchParams(placed)
    if ([...new URLSearchParams(scoped.search).keys()].some(name => !before.has(name))) PageUrl.restored()
    return true
  }
}

const presetKey = 'notrecode.profile-layout'

/** Whether this browser has not applied the profile's preset yet; marks it applied. */
const presetDue = (profile: string, layout: string): boolean => {
  const marker = `${profile}:${layout}`
  try {
    if (globalThis.localStorage.getItem(presetKey) === marker) return false
    globalThis.localStorage.setItem(presetKey, marker)
  } catch {
    // No storage: apply it every load rather than never.
  }
  return true
}

/** One message once, for a request the update left in the Model: the key restarts it for the next request. */
const once = (message: ShellMessage | null) => (message === null ? Stream.empty : Stream.make(message))

/** The places store loads with its first write, not with the page's entry. */
const panelPlaces = loadChunk(() => import('./panel-places.ts'))

/**
 * The focused tab and where it stands (its group, its dock), `''` for a thread tab or a layout not restored yet: the place
 * a kind opens in next is where its last active tab stood (owner 2026-12-21), so a tab moved then closed still counts.
 */
const focusedSpot = (model: ShellModel): string => {
  if (!model.panels.restored) return ''
  const layout = model.panels.layout
  const focused = ShellRead.focusedPanel(layout)
  if (focused === undefined || focused.kind === shellKinds.thread || layout.active === null) return ''
  return [focused.id, layout.active, Layouts.dockOf(layout, layout.active) ?? '', Layouts.mainGroups(layout).indexOf(layout.active)].join('\n')
}

const isMod = (event: KeyboardEvent) => event.metaKey || event.ctrlKey

/** The row lookup and the long press (`row-press.ts`), fetched as the page subscribes; a key before then names no row. */
let rowPress: typeof import('./row-press.ts') | undefined

const rowLookup = (registry: ShellRegistry) => ({ kinds: registry.rowKinds, editable })

/**
 * A phone's long press on such a row is Mod+. on it: the same command, opened as a sheet. On a rail view it
 * opens the tab's menu, hung from that item (`wb-tab-<panel>`), and on a rail folder the folder's menu, as iOS's and Android's tab switchers do.
 */
const longPress = (registry: ShellRegistry): Stream.Stream<ShellMessage> =>
  Stream.unwrap(
    pageCode(() => import('./row-press.ts')).pipe(
      Effect.tap(chunk => Effect.sync(() => (rowPress = chunk))),
      Effect.map(chunk =>
        Stream.merge(
          Stream.merge(
            chunk.longPress(rowLookup(registry)).pipe(Stream.map(pressed => ShellMessage.PressedShortcut({ keys: 'Mod+.', ...pressed }))),
            Stream.mergeAll([chunk.ownMenuLongPress, chunk.rowSwipe, chunk.sheetDrag, chunk.keyboardFlick, chunk.composerHold], { concurrency: 'unbounded' }),
          ),
          chunk.menuLongPress.pipe(
            Stream.map(pressed =>
              ShellMessage.GotPanelsMessage({
                message: LayoutMessage.ToggledMenu({
                  menu: pressed._tag === 'RailFolder' ? `folder:${pressed.folder}` : TabMenu.keyFor(pressed.panel, `wb-tab-${pressed.panel}`),
                }),
              }),
            ),
          ),
        ),
      ),
    ),
  )

/** What the key listener reads at each press: the overlays now open and the active keymap's web bindings. */
interface KeyListenerState {
  palette: boolean
  sidebar: boolean
  replay: boolean
  following: boolean
  keymap: ReadonlyArray<KeymapBinding>
  context: Readonly<Record<string, boolean>>
}

/** A key the central dispatcher answered, and whether the browser's own default must stay cancelled. */
interface KeyOutcome {
  readonly message: ShellMessage
  readonly prevent: boolean
  readonly stopPropagation?: boolean
}

/**
 * The page's own keys, resolved synchronously from the press: the native listener runs `preventDefault` before it
 * returns, which a `Stream.fromEventListener` pipeline only did later, after the browser had already opened its print or
 * find sheet.
 *
 * ⌘K / Ctrl-K anywhere, Mod+. on a list row a plugin's `RowKind` names, and Escape while an overlay or the phone drawer
 * is open: the keys the page answers outside a field's own. The drawer's Escape is here too: the focus may still be on
 * the button that opened it. `/` outside a field goes to the thread search (Linear's), and Alt+↑/↓ to the previous or
 * next thread (Slack's, VS Code's). While the focused thread replays, `,` and `.` step its events and Escape goes back
 * to live (`WebCommands.keys(actions)` decides which, from the frame).
 */
const keyOutcome = (event: KeyboardEvent, open: KeyListenerState, registry: ShellRegistry): KeyOutcome | undefined => {
  const plainMod = isMod(event) && !event.altKey && !event.shiftKey
  if (plainMod && (event.key.toLowerCase() === 'k' || (event.key === '.' && !open.palette))) {
    // What had the focus when the palette opened: closing it gives the caret back there, not to the composer. A
    // focused list row a plugin's `RowKind` names (never a text field) opens the palette on its actions.
    const row = rowPress?.rowAt(rowLookup(registry), event.target)
    const keys = event.key === '.' ? 'Mod+.' : 'Mod+K'
    const from = event.target instanceof HTMLElement ? event.target.id : ''
    return {
      message: row === undefined ? ShellMessage.PressedShortcut({ keys, from }) : ShellMessage.PressedShortcut({ keys, from, row }),
      prevent: true,
      stopPropagation: true,
    }
  }
  // The palette's body answers its own Escape (back one level from a row's actions or their form, then closed): it
  // has already redrawn by now, so the press it answered is known by its cancelled default, not by where it landed.
  // The model seat's picker answers its own Escape (its popover's close).
  if (event.key === 'Escape' && !event.defaultPrevented && (open.palette || open.sidebar))
    return { message: ShellMessage.PressedShortcut({ keys: 'Escape', from: '' }), prevent: true }
  // Escape stops following from the page's own listener, so a press that lands before follow mode's lazy chunk is in
  // still ends it (owner round 40: Escape always stops).
  if (event.key === 'Escape' && open.following && !event.defaultPrevented) return { message: ShellMessage.Unfollowed(), prevent: false }
  if (event.key === '/' && !isMod(event) && !event.altKey && !editable(event.target))
    return { message: ShellMessage.PressedShortcut({ keys: '/', from: '' }), prevent: true }
  if (
    event.altKey &&
    !isMod(event) &&
    !event.shiftKey &&
    (event.key === 'ArrowUp' || event.key === 'ArrowDown') &&
    !event.defaultPrevented &&
    !ownsAltArrows(event.target)
  )
    return { message: ShellMessage.PressedShortcut({ keys: `Alt+${event.key}`, from: '' }), prevent: true }
  // The scrubber's own range takes no text, so the step keys still answer while it has the focus.
  const typing = editable(event.target) && !(event.target instanceof HTMLInputElement && event.target.type === 'range')
  if (open.replay && (event.key === ',' || event.key === '.') && !isMod(event) && !event.altKey && !event.defaultPrevented && !typing)
    return { message: ShellMessage.PressedShortcut({ keys: event.key, from: '' }), prevent: true }
  // Not cancelled: an open dialog still closes on its own Escape, and the binding holds only once no overlay is open.
  if (open.replay && event.key === 'Escape' && !event.defaultPrevented && !typing)
    return { message: ShellMessage.PressedShortcut({ keys: 'Escape', from: '' }), prevent: false }
  // A key a page command's own binding names (`PageCommand.keys`, or the page's `key-bindings.ts`, such as Mod+F for
  // Find in thread), or an active keymap binding names: every bound Mod/Ctrl chord cancels the browser's native command
  // here, once, rather than in each handler.
  const chord = WebKeys.chordOf(event)
  if (chord !== undefined && !event.defaultPrevented) {
    const custom = keymapEntryFor(open.keymap, chord, { ...open.context, ...webKeyTargetContext(event.target) }) !== undefined
    const bound = [...WebKeys.bindings, ...WebKeys.contributed(registry.pageCommands()).bindings].some(binding => binding.keys === chord)
    if (custom || bound)
      return {
        message: ShellMessage.PressedShortcut({ keys: chord, from: event.target instanceof HTMLElement ? event.target.id : '' }),
        prevent: true,
        stopPropagation: true,
      }
  }
  return undefined
}

const keys = (open: KeyListenerState, registry: ShellRegistry): Stream.Stream<ShellMessage> =>
  Stream.callback<ShellMessage>(queue =>
    Effect.acquireRelease(
      Effect.sync(() => {
        const listener = (event: KeyboardEvent) => {
          const outcome = keyOutcome(event, open, registry)
          if (outcome === undefined) return
          if (outcome.prevent) event.preventDefault()
          if (outcome.stopPropagation === true) event.stopPropagation()
          Queue.offerUnsafe(queue, outcome.message)
        }
        document.addEventListener('keydown', listener)
        return () => document.removeEventListener('keydown', listener)
      }),
      cleanup => Effect.sync(cleanup),
    ),
  )

/**
 * `G` then `N` / `G` then `S` anywhere outside a field: a sequence, folded by `key-sequence.ts` on the events' own
 * timestamps, then answered as the key it is -- `PressedShortcut` runs whatever `WebCommands.keys(actions)` binds `G N` to. Only
 * the second key is the page's, so the first `G` stays a key the focused field or list may still want.
 */
const sequences = (registry: ShellRegistry): Stream.Stream<ShellMessage> =>
  Stream.fromEventListener<KeyboardEvent>(document, 'keydown').pipe(
    Stream.mapAccum(
      () => sequenceIdle,
      (state, event) => {
        const next = sequenceStep({
          state,
          key: event.key,
          at: event.timeStamp,
          plain: !event.metaKey && !event.ctrlKey && !event.altKey && !editable(event.target),
          seconds: [
            ...sequenceKeys,
            ...WebKeys.contributed(registry.pageCommands()).bindings.flatMap(binding => (binding.keys.startsWith('G ') ? [binding.keys.slice(2)] : [])),
          ],
        })
        if (next.keys === undefined) return [next.state, []] as const
        // The key that completes a sequence is the page's: no caret, no list cursor, no browser shortcut.
        event.preventDefault()
        return [next.state, [next.keys]] as const
      },
    ),
    Stream.map(keys => ShellMessage.PressedShortcut({ keys, from: '' })),
  )

/** An internal link the person followed: same origin, a plain click, no new tab or download. */
const internalLink = (event: MouseEvent): URL | undefined => {
  if (event.defaultPrevented || event.button !== 0 || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return undefined
  const anchor = event.target instanceof Element ? event.target.closest('a[href]') : null
  if (!(anchor instanceof HTMLAnchorElement) || anchor.target !== '' || anchor.hasAttribute('download')) return undefined
  const url = new URL(anchor.href, globalThis.location.href)
  return url.origin === globalThis.location.origin && url.pathname === globalThis.location.pathname ? url : undefined
}

/**
 * The address bar as the page's input: Back, Forward and a pasted link land as `ChangedUrl`, and an internal link the
 * person follows is a URL the page follows (`RequestedUrl`); the place subscription writes the entry.
 */
const urlChanges: Stream.Stream<ShellMessage> = Stream.merge(
  Stream.fromEventListener(globalThis, 'popstate').pipe(Stream.map(() => ShellMessage.ChangedUrl({ search: PageUrl.search() }))),
  Stream.fromEventListener<MouseEvent>(document, 'click').pipe(
    Stream.flatMap(event => {
      const url = internalLink(event)
      if (url === undefined) return Stream.empty
      event.preventDefault()
      return Stream.make(ShellMessage.RequestedUrl({ external: false, search: url.search.replace(/^\?/u, '') }))
    }),
  ),
)

/** A press on a warning's step button, wherever a view drew it (`HintActions.buttons`): the page takes that step. */
const hintPresses: Stream.Stream<ShellMessage> = Stream.fromEventListener<MouseEvent>(document, 'click').pipe(
  Stream.flatMap(event => {
    const button = event.target instanceof Element ? event.target.closest(`[${HintActions.attribute}]`) : null
    return Option.match(HintActions.decode(button?.getAttribute(HintActions.attribute) ?? null), {
      onNone: () => Stream.empty,
      onSome: action => Stream.make(ShellMessage.HintPressed({ action })),
    })
  }),
)

/**
 * `notre serve --hot`'s web rebuilds, current first, so they are followed after an opened thread's messages. A server that
 * cannot answer is not hot to this page.
 */
const hotUpdates = Stream.unwrap(KernelClient.use(client => Effect.succeed(WaitingLine.of(client).watch(client.stream(serveHot, {}))))).pipe(
  Stream.map(hot => ShellMessage.ReceivedHot({ hot })),
  Stream.catch(() => Stream.make(ShellMessage.ReceivedHot({ hot: null }))),
)

/** `web.quickActions`, followed live: the actions the phone corner button holds. */
const quickActions = followWebSettings(['web.quickActions']).pipe(Stream.map(([value]) => ShellMessage.ReceivedQuickActions({ bound: boundOf(value) })))

/** `web.searchPins`, followed live: the results pinned to the top of Search. */
const searchPins = followWebSettings(['web.searchPins']).pipe(Stream.map(([value]) => ShellMessage.ReceivedSearchPins({ pins: SearchPins.of(value) })))

/** `web.keymapPresets`, `web.keymapActive` and `web.keymapBindings`, followed live: the web surface's bindings. */
const keymap = followWebSettings(['web.keymapPresets', 'web.keymapActive', 'web.keymapBindings']).pipe(
  Stream.map(([presets, active, overrides]) =>
    ShellMessage.ReceivedKeymap({
      keymap: resolveKeymap({
        presets: [...builtinKeymapPresets, ...decodeKeymapPresets(presets)],
        active: decodeKeymapActive(active),
        overrides: decodeKeymapBindings(overrides),
        surface: 'web',
      }),
    }),
  ),
)

/**
 * `web.layoutPreset` and `web.layoutPresets`, followed live: keeps Restore default layout on the chosen preset's
 * document. A new device reads it with its first layout load (`layout-store.ts`), where the store has no saved document.
 */
const defaultLayout = followWebSettings(['web.layoutPreset', 'web.layoutPresets']).pipe(
  Stream.map(([selected, declared]) =>
    layoutPresetDocument([...builtinLayoutPresets, ...decodeLayoutPresets(declared)], typeof selected === 'string' ? selected : undefined),
  ),
  Stream.tap(layout => Effect.sync(() => ShellLayout.setDefaultLayout(layout))),
  Stream.drain,
)

/** `web.phoneBar` and `web.searchOpensIn`, followed live: the phone bar's places (absent is today's bar) and how Search opens. */
const phoneBar = followWebSettings(['web.phoneBar', 'web.searchOpensIn']).pipe(
  Stream.map(([value, search]) => ShellMessage.ReceivedPhoneBar({ phoneBar: decodePhoneBar(value), search: search === 'palette' ? 'palette' : 'screen' })),
)

/** The main area's tab cap (`web.maxTabs`), followed live. */
const maxTabs = followWebSettings(['web.maxTabs']).pipe(
  Stream.map(([max]) => ShellMessage.GotPanelsMessage({ message: LayoutMessage.SetMaxTabs({ max: typeof max === 'number' ? max : 8 }) })),
)

const decodeRailKinds = Schema.decodeUnknownOption(Schema.Array(Schema.String))

/** `web.railKinds`, read once per plugin generation: the kinds a new device's rail is offered, or `null` for every kind that asks. */
const railKinds = followWebSettings(['web.railKinds']).pipe(
  Stream.runHead,
  Effect.map(read => Option.getOrNull(Option.flatMap(Option.flatMap(read, ([value]) => Option.fromNullishOr(value)), value => decodeRailKinds(value)))),
)

const decodeRegionLayout = Schema.decodeUnknownOption(RegionLayout)

const decodePanelNames = Schema.decodeUnknownOption(Schema.Record(Schema.String, Schema.String))

/**
 * `web.panelNames`, followed live: the registry draws each kind under the person's name (the rail, the tabs, the
 * palette), and the Model holds them so the page draws again. A value that does not decode is no names.
 */
const panelNames = (registry: ShellRegistry) =>
  followWebSettings(['web.panelNames']).pipe(
    Stream.map(([names]) => Option.getOrElse(decodePanelNames(names ?? {}), () => ({}))),
    Stream.tap(names => Effect.sync(() => registry.rename(names))),
    Stream.map(names => ShellMessage.ReceivedPanelNames({ names })),
  )

/** `web.regions`, followed live: a value that does not decode is the default layout. */
const regionLayout = followWebSettings(['web.regions']).pipe(
  Stream.map(([layout]) => Option.getOrElse(decodeRegionLayout(layout ?? {}), () => ({}))),
  Stream.tap(layout => Effect.sync(() => slotRegions.follow(layout))),
  Stream.map(layout => ShellMessage.ReceivedRegionLayout({ layout })),
)

/**
 * What follows a setting and draws nothing on the first screen loads after the page (`settings-follow.ts`): each of these
 * waits for a settings read, which itself loads after the page.
 */
const settingsFollow = (pick: (streams: (typeof import('./settings-follow.ts'))['settingsFollow']) => Stream.Stream<ShellMessage, never, KernelClient>) =>
  Stream.unwrap(pageCode(() => import('./settings-follow.ts')).pipe(Effect.map(module => pick(module.settingsFollow))))

const webmcpContracts = loadChunk(() => import('@notrecode/webmcp/contracts'))

/** One `webmcp.page` read for this tab: whether it pairs on load (`webmcp.autoPair`), folded (`webmcp.strip`) or not. */
const webmcpAutoCheck = Stream.fromEffect(
  webmcpContracts.pipe(
    Effect.flatMap(contracts => KernelClient.use(client => client.invoke(contracts.webmcpPage, { origin: globalThis.location.origin }))),
    Effect.map(access => ({ pair: access.autoPair, folded: access.strip === 'folded' })),
    Effect.orElseSucceed(() => ({ pair: false, folded: false })),
    Effect.map(ShellMessage.WebMcpAutoChecked),
  ),
)

interface PluginUiLoaded {
  readonly entries: number
  readonly enabled: ReadonlyArray<string>
}

export interface ShellSubscriptionOptions {
  readonly shell: ShellUpdate
  /** The page's panel kinds: the ones declaring a badge (`PanelKind.badge`) have their count read. */
  readonly registry: ShellRegistry
  readonly shellActions: ShellActions
  /** Registers the plugins' UI contributions (`ui.contributions`) on the shell's registry and reads the enabled plugins. */
  readonly loadPluginUi: (generation: {
    readonly plugins: ReadonlyArray<{ readonly id: string; readonly version: string }>
  }) => Effect.Effect<PluginUiLoaded, unknown, KernelClient>
  /** The page's dialog surface: every open and settle becomes `DialogChanged`, so the Model holds what it shows. */
  readonly dialogs: DialogHost
  /** The WebMCP bridge (`@notrecode/webmcp/web/page-agent`, a lazy chunk): it reads the newest Model and answers with the shell's messages. */
  readonly pageAgent?:
    | ((options: { readonly messages: ShellMessages; readonly model: () => ShellModel }) => Stream.Stream<ShellMessage, never, KernelClient>)
    | undefined
}

export const makeShellSubscriptions = (options: ShellSubscriptionOptions) => {
  const write = makePlaceWriter()
  let latest: ShellModel | undefined
  // What Settings › Export saves before it reads this device's stored layout: the arrangement on screen, through the same
  // `docklayout.set` the layout's own save makes. A guest's layout is not the kernel's, and one not restored yet is still
  // the stored one (saving now would overwrite it with the default).
  pageLayout.provide(
    Effect.suspend(() => {
      const device = viewer.guest() ? '' : BrowserDevice.current()
      if (device === '' || latest?.panels.restored !== true) return Effect.succeed(device)
      const document = options.shell.layout.helpers.deviceDocument(latest.panels)
      return KernelClient.use(client => kernelStore({ device, invoke: client.invoke }).save(document)).pipe(Effect.as(device))
    }),
  )
  /** What the key listener reads at each press; the listener never restarts, so a key right after a close is kept. */
  const overlays: KeyListenerState = { palette: false, sidebar: false, replay: false, following: false, keymap: [], context: {} }

  return (model: ShellModel): ReadonlyArray<Subscription.Subscription<ShellMessage, KernelClient>> => {
    latest = model
    overlays.palette = model.palette.open
    overlays.sidebar = model.sidebarOpen
    overlays.replay = (model.threads[model.currentPanel]?.threadView.scrub ?? null) !== null
    overlays.following = model.follow !== null
    overlays.keymap = model.keymap.bindings
    overlays.context = webKeyContext(model)
    // The thread the chrome acts on, for the views that follow it (`FocusedThread`): focusing another kind keeps it.
    document.documentElement.setAttribute(focusedThreadAttribute, ShellRead.tabThreadId(model))
    // Project scope (views-and-projects VP4, VP9): whether the layout turns it on, and the folder a focused new-thread tab
    // opens in, which has no thread to read its project from. The bubblify plugin reads both; nothing else does.
    // With no project column drawn (its plugin off, its item hidden) or the layout keeping scope off, no view follows a
    // scoped project: the shell clears what the column last wrote, so each view shows its own picker again (VP4, VP7).
    // The bubbles the layout names (VP18, `projects`, absent: every project) go on the page in this same pass, so a layout
    // preset applied changes the scope and its bubbles together, and only while the bubbles show.
    const bubbles = model.panels.layout.projects
    const apps = model.panels.layout.apps
    if (Regions.scopesProject(options.registry, model)) {
      if (bubbles === undefined) document.documentElement.removeAttribute(layoutProjectsAttribute)
      else document.documentElement.setAttribute(layoutProjectsAttribute, JSON.stringify(bubbles))
      if (apps === undefined) document.documentElement.removeAttribute(layoutAppsAttribute)
      else document.documentElement.setAttribute(layoutAppsAttribute, JSON.stringify(apps))
      document.documentElement.setAttribute(layoutProjectScopeAttribute, '')
    } else {
      document.documentElement.removeAttribute(layoutProjectScopeAttribute)
      document.documentElement.removeAttribute(layoutProjectsAttribute)
      document.documentElement.removeAttribute(layoutAppsAttribute)
      document.documentElement.removeAttribute(scopedProjectAttribute)
    }
    const draft =
      ShellRead.tabThreadId(model) === '' ? ShellRead.threadPanelsOf(model.panels.layout).find(panel => panel.id === ShellRead.currentTab(model)) : undefined
    document.documentElement.setAttribute(focusedDraftProjectAttribute, ShellLayout.projectOf(draft))
    // The views shown now (the focused tab's, each side dock's unless folded), for the project's apps to mark theirs (VP8).
    document.documentElement.setAttribute(shownPanelKindsAttribute, ShellLayout.shownKinds(model.panels.layout).join(' '))
    // Who the page follows, for the watching chip's avatars (owner round 40): the followed one is marked, a press stops.
    document.documentElement.setAttribute(followingAttribute, model.follow?.participant ?? '')
    // The shared panel the followed one is in, for a view of it open here (a board shows their board and their view).
    const followedShared = model.follow?.shared
    document.documentElement.setAttribute(followingSharedAttribute, followedShared === undefined ? '' : `${followedShared.kind} ${followedShared.id}`)
    // The bottom bar is on screen (the condition `core:phone-nav` draws it under), for the blur behind a phone's open menu.
    document.documentElement.toggleAttribute(phoneNavAttribute, model.panels.phone && model.panels.focused === null)
    const connected = model.status === 'connected'
    const place = ShellRead.placeOf(model)
    const webmcpOn = model.enabledPlugins.includes('webmcp') && connected
    const pageAgentOn = webmcpOn && model.webmcpRequested
    const autoPairCheck = webmcpOn && model.pluginsLoaded && model.webmcpAuto === 'unchecked' && !model.webmcpRequested
    const phoneBarSetting = Option.getOrUndefined(model.phoneBar)
    const phoneBadgeSourcesHere =
      connected && model.panels.phone && phoneBarSetting !== undefined
        ? PhonePlaces.badgeSources(
            phoneBarSetting,
            resolvePhonePlaces(phoneBarSetting, {
              inbox: PhonePlaces.inbox(options.registry.kinds(), model.pluginsLoaded),
              known: kind => options.registry.kind(kind) !== undefined,
              guest: viewer.guest(),
            }),
          )
        : []
    const badgeSources = connected ? [...PanelBadgeCounts.sourcesOf(options.registry.kinds()), ...phoneBadgeSourcesHere] : []
    // Presses under way: the panels a press showed before its operation answered, and a command waiting for its code.
    const pressed = [...model.opening.map(entry => entry.press), ...(model.pageRun === null ? [] : [commandPresses.of(model.pageRun.id, model.pageRun.input)])]
    return [
      Subscription.make(
        'status',
        Stream.unwrap(KernelClient.use(client => Effect.succeed(client.status))).pipe(
          // Back after a drop: the parts whose code could not load while it was down are asked for again, waited for by nobody.
          Stream.tap(status => Effect.sync(() => (status === 'connected' ? void PageParts.again() : undefined))),
          Stream.map(status => ShellMessage.ReceivedStatus({ status })),
          Stream.catch(() => Stream.make(ShellMessage.ReceivedStatus({ status: 'closed' }))),
        ),
      ),
      Subscription.make(
        'next-attempt',
        Stream.unwrap(KernelClient.use(client => Effect.succeed(client.nextAttempt))).pipe(
          Stream.map(next => ShellMessage.ReceivedNextAttempt({ next: next ?? null })),
          Stream.catch(() => Stream.empty),
        ),
      ),
      // A newer build the page cannot swap in place: the bar offers the reload (`build-skew.ts`).
      Subscription.make('build-updates', BuildSkew.updates.pipe(Stream.map(refused => ShellMessage.ReceivedUpdate({ refused })))),
      // The reconnect countdown's clock runs only while an attempt waits; a connected page costs no timer.
      Subscription.make('connection-clock', model.nextAttempt !== null, on => (on ? connectionClock : Stream.empty)),
      // A drop says so only once it lasted two seconds (Discord, Linear): a blip never draws a card.
      Subscription.make('offline-grace', model.status !== 'connected' && !model.offlineShown, on => (on ? offlineGrace : Stream.empty)),
      Subscription.make('dial-on-return', model.status === 'reconnecting', on => (on ? dialOnReturn : Stream.empty)),
      // "Back online" shows for a moment after a drop the page showed, then the card goes.
      Subscription.make('reconnected', model.reconnected, on =>
        on ? Stream.fromEffect(Effect.as(Effect.sleep('2200 millis'), ShellMessage.SettledReconnect())) : Stream.empty,
      ),
      // The rail's Undo toast stays six seconds, then goes; a newer hide starts its own.
      // Follow mode (M2) loads with the first follow.
      // An agent is followed from a thread (M38): its runs there, so following it from another thread is another follow.
      Subscription.make('follow', [model.follow?.participant ?? '', model.follow?.thread ?? ''] as const, ([participant, thread]) =>
        participant === ''
          ? Stream.empty
          : Stream.unwrap(
              pageCode(() => import('@notrecode/presence/web/follow')).pipe(
                Effect.map(follow => follow.Follow.track(participant, thread === '' ? undefined : thread)),
              ),
            ).pipe(
              Stream.map(heard =>
                heard._tag === 'Moved'
                  ? ShellMessage.FollowMoved({ thread: heard.thread, panel: heard.panel, anchor: heard.anchor, shared: heard.shared })
                  : ShellMessage.InterruptedFollow(),
              ),
            ),
      ),
      Subscription.make('rail-undo', model.railUndo?.panel ?? '', panel =>
        panel === '' ? Stream.empty : Stream.fromEffect(Effect.as(Effect.sleep('6 seconds'), ShellMessage.SettledRailUndo({ panel }))),
      ),
      Subscription.make('url', urlChanges),
      Subscription.make('hint-presses', hintPresses),
      Subscription.make(
        'page-dialog',
        Stream.callback<ShellMessage>(queue =>
          Effect.gen(function* () {
            const changed = () => Queue.offerUnsafe(queue, ShellMessage.DialogChanged({ dialog: options.dialogs.pending() ?? null }))
            yield* Effect.acquireRelease(
              Effect.sync(() => options.dialogs.subscribe(changed)),
              unsubscribe => Effect.sync(unsubscribe),
            )
            // A question asked before the shell listened still shows.
            if (options.dialogs.pending() !== undefined) changed()
            return yield* Effect.never
          }),
        ),
      ),
      // Open through a drop: the transport resumes it from its cursor, where a new watch would start from a snapshot.
      Subscription.make('thread-titles', model.status !== 'closed', on => (on ? threadTitles : Stream.empty)),
      Subscription.make('thread-order', threadOrderChannel.changes.pipe(Stream.map(threads => ShellMessage.ReceivedThreadOrder({ threads: [...threads] })))),
      Subscription.make('thread-pins', threadPinsChannel.changes.pipe(Stream.map(pins => ShellMessage.ReceivedThreadPins({ pins: { ...pins } })))),
      Subscription.make('keymap', connected, on => (on ? keymap : Stream.empty)),
      Subscription.make('default-layout', connected, on => (on ? defaultLayout : Stream.empty)),
      Subscription.make('quick-actions', connected, on => (on ? quickActions : Stream.empty)),
      Subscription.make('search-pins', connected, on => (on ? searchPins : Stream.empty)),
      Subscription.make('phone-bar', connected, on => (on ? phoneBar : Stream.empty)),
      Subscription.make('max-tabs', connected, on => (on ? maxTabs : Stream.empty)),
      Subscription.make('page-settings', connected, on => (on ? settingsFollow(streams => streams.page) : Stream.empty)),
      Subscription.make('hot', connected, on => (on ? hotUpdates : Stream.empty)),
      Subscription.make('region-layout', connected, on => (on ? regionLayout : Stream.empty)),
      Subscription.make('panel-names', connected, on => (on ? panelNames(options.registry) : Stream.empty)),
      // Read again on every Modified or search start, so a value written outside this page is listed.
      Subscription.make(
        'settings-index',
        [connected && ShellRead.settingsShowing(model), model.settingsSections.modified, model.settingsSections.query !== ''],
        ([on]) => (on ? settingsFollow(streams => streams.index) : Stream.empty),
      ),
      Subscription.make('keys', keys(overlays, options.registry)),
      // The model seat says when its picker opens or closes, so the page's state reports it as an overlay.
      Subscription.make('seat-popover', composerSeat.open.changes.pipe(Stream.map(anchor => ShellMessage.ChangedSeatPopover({ anchor })))),
      // What new threads start on is a setting (`agent-loop.modelRoute`, written by Use for new threads, `page.models.effort`
      // or the CLI): the page reads it again on its own change, so no picker command tells it by name.
      Subscription.make('installation-route', connected, on =>
        on ? changeSignals({ settings: key => key === routeSetting }).pipe(Stream.map(() => ShellMessage.InstallationRouteChanged())) : Stream.empty,
      ),
      // The kinds' counts restart with the kinds declaring one: a plugin turned on adds its pill, one turned off drops it.
      Subscription.make('panel-badges', JSON.stringify(badgeSources), () =>
        PanelBadgeCounts.counts(badgeSources).pipe(Stream.map(count => ShellMessage.ReceivedBadge(count))),
      ),
      Subscription.make('key-sequences', sequences(options.registry)),
      Subscription.make('long-press', longPress(options.registry)),
      // The phone corner button's press-and-hold fan (`quick-actions-press.ts`), loaded with the phone layout and while open.
      Subscription.make('quick-press', connected && model.panels.phone, on =>
        on ? Stream.unwrap(pageCode(() => import('./quick-actions-press.ts')).pipe(Effect.map(chunk => chunk.quickPress))) : Stream.empty,
      ),
      Subscription.make('quick-dismiss', model.quickActions.open, on =>
        on ? Stream.unwrap(pageCode(() => import('./quick-actions-press.ts')).pipe(Effect.map(chunk => chunk.quickDismiss))) : Stream.empty,
      ),
      // Plugin UI registers once connected, after a reconnect and with every generation (a plugin turned on or off). A
      // generation after the first may come with a new web build (`notre serve --hot`): the page checks it, as after a
      // reconnect, and swaps the views that changed.
      Subscription.make('plugin-ui', connected, on =>
        on
          ? Stream.unwrap(KernelClient.use(client => Effect.succeed(client.generations))).pipe(
              Stream.zipWithIndex,
              Stream.mapEffect(([generation, index]) =>
                options.loadPluginUi(generation).pipe(
                  // Answering "loaded" with nothing registered drew every restored panel as gone ("No plugin provides…")
                  // and dropped its rail item until the next generation.
                  retriedPluginUi,
                  // The rail the installation names is read with the kinds, so the first offers already follow it.
                  Effect.zip(railKinds, { concurrent: true }),
                  Effect.map(([loaded, named]) => ShellMessage.LoadedPluginUi({ entries: loaded.entries, enabled: [...loaded.enabled], railKinds: named })),
                  Effect.orElseSucceed(() => ShellMessage.LoadedPluginUi({ entries: 0, enabled: [] })),
                  // An item gone while its plugin was away is registered again now.
                  Effect.tap(() => Effect.sync(() => void PageParts.again())),
                  Effect.tap(() => (index > 0 ? Effect.forkDetach(BuildSkew.afterReconnect) : Effect.void)),
                ),
              ),
              Stream.catch(() => Stream.empty),
            )
          : Stream.empty,
      ),
      Subscription.make('thread-panel-request', JSON.stringify(model.threadPanelRequest), () =>
        once(model.threadPanelRequest === null ? null : ShellMessage.RequestedThreadPanel({ request: model.threadPanelRequest })),
      ),
      // Archived threads' tabs close once: the list asks, the update finds the tabs showing them.
      Subscription.make('closed-threads', model.closedThreads.join('\n'), () =>
        once(model.closedThreads.length === 0 ? null : ShellMessage.ClosedThreadTabs({ threads: model.closedThreads })),
      ),
      Subscription.make('install', installEvents.pipe(Stream.map(event => ShellMessage.ChangedInstall({ event })))),
      // A host that drew an island could not act on an ask of the page (`IslandEvents.RunAsked`, `slot-items.ts`): the
      // page takes the question, and the `ask-run` subscription below asks and runs it.
      Subscription.make('island-asked', runAsks.changes.pipe(Stream.map(asked => ShellMessage.AskedFromIsland({ asked })))),
      // A composer menu's command row runs the page command it names, as a palette row does.
      Subscription.make(
        'composer-requests',
        composerRequests.pipe(
          Stream.flatMap(request => (request._tag === 'RunPage' ? Stream.make(ShellMessage.PaletteCommandRan({ command: request.command })) : Stream.empty)),
        ),
      ),
      // A tab took the focus or moved: its kind opens there next time (`panel.places`, this device's memory).
      Subscription.make('panel-place', focusedSpot(model), spot =>
        spot === ''
          ? Stream.empty
          : Stream.fromEffect(
              panelPlaces.pipe(
                Effect.map(module => module.PanelPlacesStore.rememberFocused(model.panels.layout, shellKinds.thread)),
                Effect.ignore,
              ),
            ).pipe(Stream.drain),
      ),
      // The layout opened, closed, retargeted or focused a thread tab: the live panels follow it.
      Subscription.make('thread-panels', ShellRead.threadSyncDue(model), due => once(due === '' ? null : ShellMessage.SyncedThreadPanels())),
      // A side chat is in no list: its name is read back until its first message gave it one.
      Subscription.make('side-chat-names', connected ? ShellRead.unnamedSides(model) : '', unnamed => (unnamed === '' ? Stream.empty : sideChatNames(unnamed))),
      // A tab opened at a message (a search result in a new tab or beside) shows it once the tab is the one looked at.
      Subscription.make('thread-landing', ShellRead.landingDue(model), due => once(due === '' ? null : ShellMessage.LandedTab())),
      // A page that shows no thread has no messages for its chips and badges to wait for.
      Subscription.make('no-thread', model.panels.restored && place.thread === '', none =>
        none ? Stream.fromEffect(KernelClient.use(client => WaitingLine.of(client).noThread)).pipe(Stream.drain) : Stream.empty,
      ),
      // The place the page shows is what a link carries; the layout has to have restored first.
      Subscription.make(
        'place-url',
        [
          model.panels.restored,
          model.awaitingLayout,
          place.thread,
          place.panel,
          place.view,
          place.settings,
          model.followed.search,
          model.followed.step,
          ShellRead.showingOf(model).join(','),
        ],
        ([restored, awaitingLayout, thread, panel, view, settings, search, step, showing]) =>
          restored
            ? Stream.suspend(() => {
                const written = write(
                  { thread, panel, view, settings },
                  { search, step },
                  {
                    owners: ShellRead.scopedOwners(options.registry),
                    awaitingLayout,
                    showing: showing === '' ? [] : showing.split(','),
                  },
                )
                // The entry the address bar took (or the URL a browser step landed on): the history list's next row. A
                // step not followed yet has none: the address bar names the next place, the page still shows the last one.
                return written ? Stream.make(ShellMessage.VisitedPlace({ thread, panel, view, settings, search: PageUrl.search() })) : Stream.empty
              })
            : Stream.empty,
      ),
      // A palette approval, rejection or interrupt runs once, from the Model: the update never runs Effects itself.
      Subscription.make('palette-request', JSON.stringify(model.paletteRequest), () => {
        const request = model.paletteRequest
        if (request === null) return Stream.empty
        return Stream.fromEffect(
          Effect.gen(function* () {
            const client = yield* KernelClient
            const tools = yield* loadPaletteTools
            const answer = yield* tools.answer(client, request)

            return answer._tag === 'Failed' ? ShellMessage.PaletteFailed({ message: answer.message }) : ShellMessage.PaletteAnswered({ state: '' })
          }).pipe(Effect.catch(error => Effect.succeed(ShellMessage.PaletteFailed({ message: describeError(error) })))),
        )
      }),
      // A question an island asked the page to ask (`IslandEvents.RunAsked`): the page's own dialog, asked here, since the
      // control may be gone before the answer (a chip in a ⋯ menu unmounts as its menu closes). Only the asking is a
      // subscription, keyed by the question's own number, and the run it names is a command of the update's
      // (`RunAnsweredAsk`): a second offer arriving meanwhile reports itself instead of interrupting what the person
      // already said yes to.
      Subscription.make('ask-run', model.asked === null ? '' : String(model.asked.id), () => {
        const asked = model.asked
        if (asked === null) return Stream.empty
        return Stream.fromEffect(
          options.dialogs
            .confirm(
              asked.body === null
                ? { plugin: 'page', title: asked.title, confirmLabel: asked.confirm, tone: 'primary' }
                : { plugin: 'page', title: asked.title, body: asked.body, confirmLabel: asked.confirm, tone: 'primary' },
            )
            .pipe(
              Effect.map(confirmed => ShellMessage.AnsweredAsk({ asked, confirmed })),
              Effect.catch(error => Effect.succeed(ShellMessage.AskRefused({ message: describeError(error) }))),
            ),
        )
      }),
      Subscription.make(
        'stall-notice',
        Stream.fromEffect(pageCode(() => import('../stall-notice.ts')).pipe(Effect.flatMap(module => module.takeStallNotice))).pipe(
          Stream.filter(text => text !== null),
          Stream.map(text => ShellMessage.FoundStall({ text })),
        ),
      ),
      // The page's one toast (`toasts.show`): the shell draws it, wherever the page is, so a notice raised by a plugin is
      // read on a phone whose drawer (and its list) is closed. The raiser says what happened and, if it wants one, the
      // action it offers; the page runs that action as a page command and learns nothing about who asked.
      Subscription.make(
        'toasts',
        Stream.callback<ShellMessage>(queue =>
          Effect.gen(function* () {
            yield* Effect.acquireRelease(
              Effect.sync(() =>
                toasts.subscribe(input =>
                  Queue.offerUnsafe(
                    queue,
                    ShellMessage.Toasted({
                      message: input.message,
                      action: input.action ?? null,
                      aboveSheet: ShellToast.aboveSheet(document),
                    }),
                  ),
                ),
              ),
              unsubscribe => Effect.sync(unsubscribe),
            )

            return yield* Effect.never
          }),
        ),
      ),
      // Its time: `held` in the key, so resting the pointer or the focus on it stops the clock and letting go gives the
      // whole time again (WCAG 2.2.1).
      Subscription.make('toast-timer', model.toast === null ? '' : `${model.toast.id}:${String(model.toast.held)}`, () => {
        const toast = model.toast
        if (toast === null || toast.held) return Stream.empty
        return Stream.fromEffect(Effect.sleep(Duration.millis(ShellToast.time(toast))).pipe(Effect.as(ShellMessage.ToastExpired({ id: toast.id }))))
      }),
      // Ctrl or Cmd+Z outside a field undoes what the page's toast offers (Gmail, Linear), for as long as it offers it.
      Subscription.make('toast-undo-key', model.toast?.action == null ? '' : String(model.toast.id), key =>
        key === ''
          ? Stream.empty
          : Stream.fromEventListener<KeyboardEvent>(document, 'keydown').pipe(
              Stream.filter(isToastUndoKey),
              Stream.map(() => ShellMessage.RanToastAction()),
            ),
      ),
      // The shell actions' chunk and the palette's body load with the first open (⌘K, its button, a command), or on a
      // phone whose fan binds a command, never at boot: most loads never open the palette. Until they are in, the frame
      // draws the body's loading shapes. They are fetched together, the tools body too, which the body would otherwise
      // ask for only once it runs.
      Subscription.make(
        'shell-actions',
        model.palette.open || model.quickActionReplace !== null || (model.panels.phone && model.quickActions.bound.some(isCommandQuickAction)),
        needed =>
          needed
            ? Stream.fromEffect(
                Effect.all([options.shellActions.load, Effect.promise(() => PaletteChild.preload()), loadPaletteTools], {
                  concurrency: 'unbounded',
                  discard: true,
                }).pipe(
                  Effect.as(ShellMessage.LoadedShellActions()),
                  Effect.catchTag('ChunkLoadFailed', error => Effect.succeed(ShellMessage.PaletteFailed({ message: describeError(error) }))),
                ),
              )
            : Stream.empty,
      ),
      // A palette row's or a key's command waiting on the actions' chunk: once it is here, the update runs it.
      Subscription.make('page-run', JSON.stringify(model.pageRun), () =>
        model.pageRun === null ? Stream.empty : Stream.fromEffect(options.shellActions.load.pipe(Effect.as(ShellMessage.LoadedShellActions()))),
      ),
      // The presses under way, for views that show a button as starting while its command has not answered.
      Subscription.make('command-presses', JSON.stringify(pressed), () =>
        Stream.fromEffect(Effect.sync(() => commandPresses.publish(new Set(pressed)))).pipe(Stream.drain),
      ),
      // The look an island asked for (the active profile's) repaints the theme (the person's own pick still wins); its
      // layout preset applies once per owner and preset on this browser, so a later rearrangement is not undone at reload.
      Subscription.make('page-look', [model.look.owner, model.look.theme ?? '', model.look.layout ?? ''], ([profile, theme, layout]) =>
        Stream.fromIterable<ShellMessage>([
          ShellMessage.GotThemeMessage({ message: ThemeMessage.ProfileAsked({ theme: theme === '' ? null : theme }) }),
          ...(profile !== '' && layout !== '' && presetDue(profile, layout)
            ? [ShellMessage.GotPanelsMessage({ message: LayoutMessage.ChosePreset({ name: layout }) })]
            : []),
        ]),
      ),
      // WebMCP: while that plugin is on and the browser can take tools, agents get every exposed operation and page
      // action as a tool; `on` alone restarts it, and it reads the newest Model.
      Subscription.make('webmcp-auto-pair', autoPairCheck, on => (on ? webmcpAutoCheck : Stream.empty)),
      Subscription.make('webmcp-auto-pair-off', connected && model.webmcpAuto === 'off', on =>
        on ? settingsFollow(streams => streams.autoPairOff) : Stream.empty,
      ),
      Subscription.make('page-agent', pageAgentOn, on =>
        on && options.pageAgent !== undefined ? options.pageAgent({ messages: ShellMessage, model: () => latest ?? model }) : Stream.empty,
      ),
      ...options.shell.layout.layoutSubscriptions(model.panels, message => ShellMessage.GotPanelsMessage({ message })),
      ...Object.entries(model.threads).flatMap(([panel, thread]) =>
        ThreadPanelPart.subscriptions(
          thread,
          message => ShellMessage.GotThreadsMessage({ key: panel, message }),
          panel,
          Object.entries(model.threads).flatMap(([id, tab]) => (tab.threadView.threadId === '' ? [] : [id])),
          !ShellRead.panelCovered(model.panels.layout, panel),
        ),
      ),
      ...ThemePart.subscriptions(model.theme, message => ShellMessage.GotThemeMessage({ message })),
      ...ChromeParts.shortcutsSubscriptions(model.shortcuts, message => ShellMessage.GotShortcutsMessage({ message })),
    ]
  }
}
