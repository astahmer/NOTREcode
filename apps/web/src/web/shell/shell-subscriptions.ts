import { Subscription } from '@effect/ui'
import type { TransportClient } from '@maocode/transport/client'
import type { DialogHost } from '@maocode/ui-control/dialog'
import { agentsList } from '@maocode/agent-loop/contracts'
import { kernelStore } from '@maocode/docklayout'
import { LayoutMessage } from '@maocode/docklayout/ui/model'
import { modelsList } from '@maocode/models/contracts'
import { threadsList, threadsWatch } from '@maocode/threads/contracts'
import { loadChunk } from '@maocode/web-plugin/chunk-load'
import { focusedThreadAttribute, followingAttribute } from '@maocode/web-plugin/page-focus'
import { pageLayout } from '@maocode/web-plugin/page-sources'
import { viewer } from '@maocode/web-plugin/viewer'
import { threadOrderChannel } from '@maocode/web-plugin/shell-channel'
import { Clock, Effect, Option, Queue, Schema, Stream } from 'effect'
import { BuildSkew } from '../build-skew.ts'
import { describeError } from '../errors.ts'
import { installEvents } from '../install.ts'
import { composerRequests } from '../views/composer-requests.ts'
import { KernelClient } from '../kernel-client.ts'
import { PageUrl, type UrlStash } from '../url-state.ts'
import { loadPaletteTools } from '../views/palette-tools.ts'
import { followWebSettings } from '../web-settings.ts'
import { ChromeParts } from './chrome-parts.ts'
import { LayoutDevice } from './layout-device.ts'
import { PanelBadgeCounts } from './panel-badges.ts'
import type { ShellRegistry } from './shell-layout.ts'
import { ownsAltArrows } from './alt-arrows.ts'
import { editable, sequenceIdle, sequenceKeys, sequenceStep } from './key-sequence.ts'
import { WebKeys } from '../ui-control/key-bindings.ts'
import { RegionLayout, ShellMessage, type ShellMessages, type ShellModel } from './shell-model.ts'
import { type Place, ShellRead } from './shell-read.ts'
import type { ShellActions, ShellUpdate } from './shell-update.ts'
import { TabMenu } from './tab-menu.ts'
import { ThemeMessage, ThemePart } from './theme-part.ts'
import { ThreadPanelPart } from './thread/thread-panel-part.ts'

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
 * page last followed (two quick Backs), or the page still shows the place it last wrote (the thread it lands on is still
 * loading into the panel).
 */
const movedFrom = (place: Place, from: Place) =>
  place.thread !== from.thread || place.panel !== from.panel || place.view !== from.view || place.settings !== from.settings

/**
 * The views on screen and the ones a layout can hide (`PageUrl.scope`): a view's own parameters leave the address bar
 * with it and come back when it shows again, so a link never carries the Settings filter of a tab nobody sees.
 */
export interface PlaceScope {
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
  let stash: UrlStash = {}
  return (state: Place, followedUrl: string, scope: PlaceScope = { owners: [], showing: [] }): void => {
    const browserMoved = movedFrom(PageUrl.read(), written)
    if (wrote && browserMoved && (!movedFrom(state, written) || followedUrl !== PageUrl.search())) return
    const threadMoved = state.thread !== written.thread
    const placeMoved = threadMoved || state.panel !== written.panel
    const settingsDropped = state.settings === '' && written.settings !== ''
    const mode = !wrote || browserMoved || !movedFrom(state, written) || (settingsDropped && !placeMoved) ? 'replace' : 'push'
    wrote = true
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
  }
}

const presetKey = 'maocode.profile-layout'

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

const isMod = (event: KeyboardEvent) => event.metaKey || event.ctrlKey

/** The row lookup and the long press (`row-press.ts`), fetched as the page subscribes; a key before then names no row. */
let rowPress: typeof import('./row-press.ts') | undefined

const rowLookup = (registry: ShellRegistry) => ({ kinds: registry.rowKinds, editable })

/**
 * A phone's long press on such a row is Mod+. on it: the same command, opened as a sheet. On a switcher tab or a rail
 * view it opens the tab's menu, hung from that item (`wb-switch-<panel>`, docklayout's `switchId`, or `wb-tab-<panel>`),
 * and on a rail folder the folder's menu, as iOS's and Android's tab switchers do.
 */
const longPress = (registry: ShellRegistry): Stream.Stream<ShellMessage> =>
  Stream.unwrap(
    Effect.promise(() => import('./row-press.ts')).pipe(
      Effect.tap(chunk => Effect.sync(() => (rowPress = chunk))),
      Effect.map(chunk =>
        Stream.merge(
          chunk.longPress(rowLookup(registry)).pipe(Stream.map(pressed => ShellMessage.PressedShortcut({ keys: 'Mod+.', ...pressed }))),
          chunk.menuLongPress.pipe(
            Stream.map(pressed =>
              ShellMessage.GotPanelsMessage({
                message: LayoutMessage.ToggledMenu({
                  menu:
                    pressed._tag === 'RailFolder'
                      ? `folder:${pressed.folder}`
                      : TabMenu.keyFor(pressed.panel, pressed._tag === 'Switch' ? `wb-switch-${pressed.panel}` : `wb-tab-${pressed.panel}`),
                }),
              }),
            ),
          ),
        ),
      ),
    ),
  )

/**
 * ⌘K / Ctrl-K anywhere, Mod+. on a list row a plugin's `RowKind` names, and Escape while an overlay or the phone drawer
 * is open: the keys the page answers outside a field's own. The drawer's Escape is here too: the focus may still be on
 * the button that opened it. `/` outside a field goes to the thread search (Linear's), and Alt+↑/↓ to the previous or
 * next thread (Slack's, VS Code's). While the focused thread replays, `,` and `.` step its events and Escape goes back
 * to live (`WebCommands.keys` decides which, from the frame).
 */
const keys = (
  open: { readonly palette: boolean; readonly picker: boolean; readonly sidebar: boolean; readonly replay: boolean; readonly following: boolean },
  registry: ShellRegistry,
) =>
  Stream.fromEventListener<KeyboardEvent>(document, 'keydown').pipe(
    Stream.flatMap((event): Stream.Stream<ShellMessage> => {
      const plainMod = isMod(event) && !event.altKey && !event.shiftKey
      if (plainMod && (event.key.toLowerCase() === 'k' || (event.key === '.' && !open.palette))) {
        event.preventDefault()
        // What had the focus when the palette opened: closing it gives the caret back there, not to the composer. A
        // focused list row a plugin's `RowKind` names (never a text field) opens the palette on its actions.
        const row = rowPress?.rowAt(rowLookup(registry), event.target)
        const keys = event.key === '.' ? 'Mod+.' : 'Mod+K'
        const from = event.target instanceof HTMLElement ? event.target.id : ''
        return Stream.make(row === undefined ? ShellMessage.PressedShortcut({ keys, from }) : ShellMessage.PressedShortcut({ keys, from, row }))
      }
      // The palette's body answers its own Escape (back one level from a row's actions or their form, then closed): it
      // has already redrawn by now, so the press it answered is known by its cancelled default, not by where it landed.
      if (event.key === 'Escape' && !event.defaultPrevented && (open.palette || open.picker || open.sidebar)) {
        event.preventDefault()
        return Stream.make(ShellMessage.PressedShortcut({ keys: 'Escape', from: '' }))
      }
      // Escape stops following from the page's own listener, so a press that lands before follow mode's lazy chunk is in
      // still ends it (owner round 40: Escape always stops).
      if (event.key === 'Escape' && open.following && !event.defaultPrevented) return Stream.make(ShellMessage.Unfollowed())
      if (event.key === '/' && !isMod(event) && !event.altKey && !editable(event.target)) {
        event.preventDefault()
        return Stream.make(ShellMessage.PressedShortcut({ keys: '/', from: '' }))
      }
      if (
        event.altKey &&
        !isMod(event) &&
        !event.shiftKey &&
        (event.key === 'ArrowUp' || event.key === 'ArrowDown') &&
        !event.defaultPrevented &&
        !ownsAltArrows(event.target)
      ) {
        event.preventDefault()
        return Stream.make(ShellMessage.PressedShortcut({ keys: `Alt+${event.key}`, from: '' }))
      }
      // The scrubber's own range takes no text, so the step keys still answer while it has the focus.
      const typing = editable(event.target) && !(event.target instanceof HTMLInputElement && event.target.type === 'range')
      if (open.replay && (event.key === ',' || event.key === '.') && !isMod(event) && !event.altKey && !event.defaultPrevented && !typing) {
        event.preventDefault()
        return Stream.make(ShellMessage.PressedShortcut({ keys: event.key, from: '' }))
      }
      // Not cancelled: an open dialog still closes on its own Escape, and the binding holds only once no overlay is open.
      if (open.replay && event.key === 'Escape' && !event.defaultPrevented && !typing)
        return Stream.make(ShellMessage.PressedShortcut({ keys: 'Escape', from: '' }))
      // A plugin page command's own key (`PageCommand.keys`): only one the page does not keep and no other plugin claims.
      const chord = WebKeys.chordOf(event)
      if (chord !== undefined && !event.defaultPrevented && WebKeys.contributed(registry.pageCommands()).bindings.some(binding => binding.keys === chord)) {
        event.preventDefault()
        return Stream.make(ShellMessage.PressedShortcut({ keys: chord, from: event.target instanceof HTMLElement ? event.target.id : '' }))
      }
      return Stream.empty
    }),
  )

/**
 * `G` then `N` / `G` then `S` anywhere outside a field: a sequence, folded by `key-sequence.ts` on the events' own
 * timestamps, then answered as the key it is -- `PressedShortcut` runs whatever `WebCommands.keys` binds `G N` to. Only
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

/** The titles the shell still needs: the phone drawer, a tab's title, the palette's hints; a failed read keeps them. */
const threadTitles = Stream.unwrap(
  KernelClient.use(client =>
    Effect.succeed(
      client.stream(threadsWatch, {}).pipe(
        Stream.mapEffect(() =>
          client.invoke(threadsList, { limit: 200 }).pipe(
            Effect.map(page => ShellMessage.ReceivedThreadTitles({ threads: page.threads.map(thread => ({ threadId: thread.id, title: thread.title })) })),
            Effect.option,
          ),
        ),
        Stream.flatMap(answered => Option.match(answered, { onNone: () => Stream.empty, onSome: message => Stream.make(message) })),
        Stream.catch(() => Stream.empty),
      ),
    ),
  ),
)

/** A thread that leaves the list (archived from any client or the CLI) closes its tabs. */
const threadsLeaving = Stream.unwrap(
  KernelClient.use(client =>
    Effect.succeed(
      client.stream(threadsWatch, {}).pipe(
        Stream.flatMap(event => (event._tag === 'Removed' ? Stream.make(ShellMessage.ThreadLeftList({ threadId: event.thread })) : Stream.empty)),
        Stream.catch(() => Stream.empty),
      ),
    ),
  ),
)

const configContracts = loadChunk(() => import('@maocode/config/contracts'))

/** A read now and after every settings change; a page without the config plugin reads nothing. */
const onConfig = <A>(read: (client: TransportClient, contracts: typeof import('@maocode/config/contracts')) => Effect.Effect<A, unknown>) =>
  Stream.unwrap(
    configContracts.pipe(
      Effect.flatMap(contracts =>
        KernelClient.use(client =>
          Effect.succeed(
            Stream.concat(Stream.make(undefined), client.stream(contracts.configChanges, {})).pipe(
              Stream.mapEffect(() => read(client, contracts).pipe(Effect.option)),
              Stream.flatMap(answered => Option.match(answered, { onNone: () => Stream.empty, onSome: value => Stream.make(value) })),
            ),
          ),
        ),
      ),
    ),
  ).pipe(Stream.catch(() => Stream.empty))

/** Where Settings opens (`web.settingsOpensIn`), followed live. */
const settingsPlacement = followWebSettings(['web.settingsOpensIn']).pipe(
  Stream.map(([opensIn]) => ShellMessage.ReceivedSettingsPlacement({ opensIn: opensIn === 'overlay' ? 'overlay' : 'tab' })),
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
  Stream.map(([layout]) => ShellMessage.ReceivedRegionLayout({ layout: Option.getOrElse(decodeRegionLayout(layout ?? {}), () => ({})) })),
)

/** Every plugin's settings and the modified keys, while Settings shows: what its search and Modified filter read. */
const settingsIndex = onConfig((client, contracts) =>
  Effect.all([client.invoke(contracts.configSchema, {}), client.invoke(contracts.configDiff, {})], { concurrency: 2 }).pipe(
    Effect.map(([schema, diff]) =>
      ShellMessage.ReceivedSettingsIndex({
        index: {
          plugins: schema.plugins.map(plugin => ({
            id: plugin.id,
            title: plugin.title ?? plugin.id,
            description: plugin.description,
            settings: plugin.settings.map(setting => ({ key: setting.key, description: setting.description })),
          })),
          modified: diff.groups.flatMap(group => group.settings.map(setting => setting.key)),
        },
      }),
    ),
  ),
)

const webmcpContracts = loadChunk(() => import('@maocode/webmcp/contracts'))

/** One `webmcp.page` read for this tab: whether it pairs on load (`webmcp.autoPair`), folded (`webmcp.strip`) or not. */
const webmcpAutoCheck = Stream.fromEffect(
  webmcpContracts.pipe(
    Effect.flatMap(contracts => KernelClient.use(client => client.invoke(contracts.webmcpPage, { origin: globalThis.location.origin }))),
    Effect.map(access => ({ pair: access.autoPair, folded: access.strip === 'folded' })),
    Effect.orElseSucceed(() => ({ pair: false, folded: false })),
    Effect.map(ShellMessage.WebMcpAutoChecked),
  ),
)

/** Turn off auto-pair: one `config.set` of `webmcp.autoPair: false`, the config contracts loaded with it. */
const webmcpAutoPairOff = Stream.fromEffect(
  loadChunk(() => import('@maocode/config/contracts')).pipe(
    Effect.flatMap(contracts => KernelClient.use(client => client.invoke(contracts.configSet, { key: 'webmcp.autoPair', value: false }))),
    Effect.as(ShellMessage.WebMcpAutoPairSaved({ error: '' })),
    Effect.catch(error =>
      Effect.succeed(
        ShellMessage.WebMcpAutoPairSaved({
          error: `${describeError(error)} Run \`mao config set webmcp.autoPair false\`.`,
        }),
      ),
    ),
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
  /** The WebMCP bridge (`page-agent.ts`, a lazy chunk): it reads the newest Model and answers with the shell's messages. */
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
      const device = viewer.guest() ? '' : LayoutDevice.current()
      if (device === '' || latest?.panels.restored !== true) return Effect.succeed(device)
      const document = options.shell.layout.helpers.deviceDocument(latest.panels)
      return KernelClient.use(client => kernelStore({ device, invoke: client.invoke }).save(document)).pipe(Effect.as(device))
    }),
  )
  /** What the key listener reads at each press; the listener never restarts, so a key right after a close is kept. */
  const overlays = { palette: false, picker: false, sidebar: false, replay: false, following: false }

  return (model: ShellModel): ReadonlyArray<Subscription.Subscription<ShellMessage, KernelClient>> => {
    latest = model
    overlays.palette = model.palette.open
    overlays.picker = model.picker.open
    overlays.sidebar = model.sidebarOpen
    overlays.replay = (model.threads[model.currentPanel]?.threadView.scrub ?? null) !== null
    overlays.following = model.follow !== null
    // The thread the chrome acts on, for the views that follow it (`FocusedThread`): focusing another kind keeps it.
    document.documentElement.setAttribute(focusedThreadAttribute, ShellRead.currentThreadId(model))
    // Who the page follows, for the watching chip's avatars (owner round 40): the followed one is marked, a press stops.
    document.documentElement.setAttribute(followingAttribute, model.follow?.participant ?? '')
    const connected = model.status === 'connected'
    const place = ShellRead.placeOf(model)
    const webmcpOn = model.enabledPlugins.includes('webmcp') && connected
    const pageAgentOn = webmcpOn && model.webmcpRequested
    const autoPairCheck = webmcpOn && model.pluginsLoaded && model.webmcpAuto === 'unchecked' && !model.webmcpRequested
    const badgeSources = connected ? PanelBadgeCounts.sourcesOf(options.registry.kinds()) : []
    return [
      Subscription.make(
        'status',
        Stream.unwrap(KernelClient.use(client => Effect.succeed(client.status))).pipe(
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
      Subscription.make('build-updates', BuildSkew.updates.pipe(Stream.map(() => ShellMessage.ReceivedUpdate()))),
      // The reconnect countdown's clock runs only while an attempt waits; a connected page costs no timer.
      Subscription.make('connection-clock', model.nextAttempt !== null, on => (on ? connectionClock : Stream.empty)),
      // "Connected" shows for a moment after a drop, then the bar goes.
      Subscription.make('reconnected', model.reconnected, on =>
        on ? Stream.fromEffect(Effect.as(Effect.sleep('2200 millis'), ShellMessage.SettledReconnect())) : Stream.empty,
      ),
      // The rail's Undo toast stays six seconds, then goes; a newer hide starts its own.
      // Follow mode (M2) loads with the first follow.
      Subscription.make('follow', model.follow?.participant ?? '', participant =>
        participant === ''
          ? Stream.empty
          : Stream.unwrap(Effect.promise(() => import('./follow.ts')).pipe(Effect.map(follow => follow.Follow.track(participant)))).pipe(
              Stream.map(heard =>
                heard._tag === 'Moved'
                  ? ShellMessage.FollowMoved({ thread: heard.thread, panel: heard.panel, anchor: heard.anchor })
                  : ShellMessage.InterruptedFollow(),
              ),
            ),
      ),
      Subscription.make('rail-undo', model.railUndo?.panel ?? '', panel =>
        panel === '' ? Stream.empty : Stream.fromEffect(Effect.as(Effect.sleep('6 seconds'), ShellMessage.SettledRailUndo({ panel }))),
      ),
      Subscription.make('url', urlChanges),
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
      Subscription.make('thread-titles', connected, on => (on ? threadTitles : Stream.empty)),
      Subscription.make('thread-order', threadOrderChannel.changes.pipe(Stream.map(threads => ShellMessage.ReceivedThreadOrder({ threads: [...threads] })))),
      Subscription.make('threads-leaving', connected, on => (on ? threadsLeaving : Stream.empty)),
      Subscription.make('settings-placement', connected, on => (on ? settingsPlacement : Stream.empty)),
      Subscription.make('region-layout', connected, on => (on ? regionLayout : Stream.empty)),
      Subscription.make('panel-names', connected, on => (on ? panelNames(options.registry) : Stream.empty)),
      // Read again on every Modified or search start, so a value written outside this page is listed.
      Subscription.make(
        'settings-index',
        [connected && ShellRead.settingsShowing(model), model.settingsSections.modified, model.settingsSections.query !== ''],
        ([on]) => (on ? settingsIndex : Stream.empty),
      ),
      Subscription.make('keys', keys(overlays, options.registry)),
      // The kinds' counts restart with the kinds declaring one: a plugin turned on adds its pill, one turned off drops it.
      Subscription.make('panel-badges', JSON.stringify(badgeSources), () =>
        PanelBadgeCounts.counts(badgeSources).pipe(Stream.map(count => ShellMessage.ReceivedBadge(count))),
      ),
      Subscription.make('key-sequences', sequences(options.registry)),
      Subscription.make('long-press', longPress(options.registry)),
      // Plugin UI registers once connected, after a reconnect and with every generation (a plugin turned on or off).
      Subscription.make('plugin-ui', connected, on =>
        on
          ? Stream.unwrap(KernelClient.use(client => Effect.succeed(client.generations))).pipe(
              Stream.mapEffect(generation =>
                options.loadPluginUi(generation).pipe(
                  Effect.map(loaded => ShellMessage.LoadedPluginUi({ entries: loaded.entries, enabled: [...loaded.enabled] })),
                  Effect.orElseSucceed(() => ShellMessage.LoadedPluginUi({ entries: 0, enabled: [] })),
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
      // A composer menu's command row runs the page command it names, as a palette row does.
      Subscription.make(
        'composer-requests',
        composerRequests.pipe(
          Stream.flatMap(request => (request._tag === 'RunPage' ? Stream.make(ShellMessage.PaletteCommandRan({ command: request.command })) : Stream.empty)),
        ),
      ),
      // The layout opened, closed, retargeted or focused a thread tab: the live panels follow it.
      Subscription.make('thread-panels', ShellRead.threadSyncDue(model), due => once(due === '' ? null : ShellMessage.SyncedThreadPanels())),
      // The place the page shows is what a link carries; the layout has to have restored first.
      Subscription.make(
        'place-url',
        [model.panels.restored, place.thread, place.panel, place.view, place.settings, model.followedUrl, ShellRead.showingOf(model).join(',')],
        ([restored, thread, panel, view, settings, followedUrl, showing]) =>
          restored
            ? Stream.fromEffect(
                Effect.sync(() => {
                  write({ thread, panel, view, settings }, followedUrl, {
                    owners: ShellRead.scopedOwners(options.registry),
                    showing: showing === '' ? [] : showing.split(','),
                  })
                  // The entry the address bar took (or the URL a browser step landed on): the history list's next row.
                  return ShellMessage.VisitedPlace({ thread, panel, view, settings, search: PageUrl.search() })
                }),
              )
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
      // The shell actions' chunk, fetched once right after boot: the palette lists them from the first ⌘K.
      Subscription.make('shell-actions', Stream.fromEffect(options.shellActions.load.pipe(Effect.as(ShellMessage.LoadedShellActions())))),
      // A palette row's or a key's command waiting on the actions' chunk: once it is here, the update runs it.
      Subscription.make('page-run', JSON.stringify(model.pageRun), () =>
        model.pageRun === null ? Stream.empty : Stream.fromEffect(options.shellActions.load.pipe(Effect.as(ShellMessage.LoadedShellActions()))),
      ),
      // Every open reads the catalog again: a plugin reload can add an agent or a model without a page reload. The agents
      // come with the model ids their CLIs last reported (`includeModels`), else the ids AI accounts keeps for them;
      // opening the picker never starts a CLI (owner round 37). The API providers' own lists come second: the picker
      // shows what is known at once, then the lists the providers answered (`read`, one bounded request each).
      Subscription.make('picker-catalog', model.picker.open, open => {
        if (!open) return Stream.empty
        const catalog = (read: boolean) =>
          Effect.gen(function* () {
            const client = yield* KernelClient
            const [agents, models] = yield* Effect.all([client.invoke(agentsList, { includeModels: true }), client.invoke(modelsList, read ? { read } : {})], {
              concurrency: 'unbounded',
            })
            return ShellMessage.PickerCatalog({ agents, models })
          })
        return Stream.concat(
          Stream.fromEffect(catalog(false).pipe(Effect.catch(error => Effect.succeed(ShellMessage.PickerFailed({ message: describeError(error) }))))),
          // A read that fails leaves the first answer on screen: the providers' kept lists are still a full catalog.
          Stream.fromEffect(catalog(true)).pipe(Stream.catch(() => Stream.empty)),
        )
      }),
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
      Subscription.make('webmcp-auto-pair-off', connected && model.webmcpAuto === 'off', on => (on ? webmcpAutoPairOff : Stream.empty)),
      Subscription.make('page-agent', pageAgentOn, on =>
        on && options.pageAgent !== undefined ? options.pageAgent({ messages: ShellMessage, model: () => latest ?? model }) : Stream.empty,
      ),
      ...options.shell.layout.layoutSubscriptions(model.panels, message => ShellMessage.GotPanelsMessage({ message })),
      ...Object.entries(model.threads).flatMap(([panel, thread]) =>
        ThreadPanelPart.subscriptions(thread, message => ShellMessage.GotThreadsMessage({ key: panel, message }), `${panel}/`),
      ),
      ...ThemePart.subscriptions(model.theme, message => ShellMessage.GotThemeMessage({ message })),
      ...ChromeParts.shortcutsSubscriptions(model.shortcuts, message => ShellMessage.GotShortcutsMessage({ message })),
    ]
  }
}
