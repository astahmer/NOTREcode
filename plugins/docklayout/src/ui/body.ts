import { IslandEvents, type IslandModule } from '@notrecode/web-plugin'
import { Option, Schema } from 'effect'
import type {
  ApprovalView,
  CodeBlockAction,
  MenuItem,
  PathOpener,
  ComposerCommand,
  PageCommand,
  RowKind,
  SlotCommand,
  UiContribution,
  ToolView,
  Walkthrough,
} from '@notrecode/runtime-contracts/ui'
import { makeModelCarry, type ModelCarry } from './model-carry.ts'
import { Params, slotItemKey } from './params.ts'
import { makeScrollKeeper } from './scroll-keep.ts'

/**
 * The page's registry of panel kinds and slot items: a kind or an item is data (id, title, icon, order) plus a lazy
 * loader for its body, so registering costs nothing until the layout draws it, and a body is an Effect UI component the
 * layout draws as a child. First-party views register here directly; third-party plugins arrive through
 * `ui.contributions` (`registerContributions` in `sources.ts`).
 */

export { Params, slotItemKey }

/** Layout navigation a body's event asks for (an island opening a thread). */
export interface PanelRequest {
  readonly kind: string
  readonly params: Params
  /** In a split beside the group the body is drawn in, instead of a tab of it. */
  readonly beside?: boolean
  /** As a tab of the group already holding a panel of this kind, else in a split as `beside`. */
  readonly besideSameKind?: boolean
  /** In place of the panel the body is drawn in, which closes. */
  readonly replace?: boolean
  /** In a new background tab, keeping the panel that asked active (Cmd/Ctrl-click). */
  readonly background?: boolean
}

/**
 * A body: the `IslandModule` a plugin's Effect UI view already is, plus an optional way to turn one of its encoded
 * events into navigation. Without `panelRequest`, an `IslandEvents.OpenPanel` event opens its panel.
 */
export interface Body<R> extends IslandModule<unknown, R> {
  readonly panelRequest?: (event: Schema.Json) => PanelRequest | undefined
}

const decodeIslandEvent = Schema.decodeUnknownOption(IslandEvents)

const panelRequestOf = <R>(body: Body<R>, event: Schema.Json): PanelRequest | undefined => {
  if (body.panelRequest !== undefined) return body.panelRequest(event)
  const decoded = Option.getOrUndefined(decodeIslandEvent(event))
  if (decoded?._tag !== 'OpenPanel') return undefined
  const { kind, params } = decoded
  if (decoded.replace === true) return { kind, params, replace: true }
  if (decoded.background === true)
    return decoded.besideSameKind === true ? { kind, params, background: true, besideSameKind: true } : { kind, params, background: true }
  if (decoded.besideSameKind === true) return { kind, params, besideSameKind: true }
  return decoded.beside === true ? { kind, params, beside: true } : { kind, params }
}

/** A body naming its own panel (`TitleChanged`), keeping its params (`ParamsChanged`) or saying it moved (`PanelMoved`); else `undefined`. */
const panelChangeOf = (event: Schema.Json) => {
  const decoded = Option.getOrUndefined(decodeIslandEvent(event))
  return decoded?._tag === 'TitleChanged' || decoded?._tag === 'ParamsChanged' || decoded?._tag === 'PanelMoved' ? decoded : undefined
}

/** A body reporting a failure while it may be out of sight (`IslandEvents.Alerted`); else `undefined`. */
const alertOf = (event: Schema.Json) => {
  const decoded = Option.getOrUndefined(decodeIslandEvent(event))
  return decoded?._tag === 'Alerted' ? decoded : undefined
}

/** A body saying what closing it would cost (`IslandEvents.ClosePrompt`); else `undefined`. */
const closePromptOf = (event: Schema.Json) => {
  const decoded = Option.getOrUndefined(decodeIslandEvent(event))
  return decoded?._tag === 'ClosePrompt' ? decoded : undefined
}

/**
 * A contribution as the registry holds it: the `ui.contributions` entry minus the tag saying which one it is and the
 * `source` saying where its code comes from, so a field added to the contract reaches the layout without a second list
 * here. `plugin` is the one field the registry relaxes: a first-party kind or item registers without one.
 */
type Contributing<Tag extends UiContribution['_tag']> = Omit<Extract<UiContribution, { readonly _tag: Tag }>, '_tag' | 'source' | 'plugin'> & {
  readonly plugin?: string
}

/**
 * A kind the layout draws: the contribution's own fields (`id`, `title`, its icon as a mask class the shell resolves,
 * `multiple`, `rail`, the `params` it opens on, its `instanceKey`, where it `opensIn`) plus the lazy body.
 */
export interface PanelKind<R = never> extends Contributing<'PanelKind'> {
  /** Opt-in: the layout draws the body as a child component; without it the shell's `panelView` draws it. */
  readonly body?: () => Promise<Body<R>>
  /**
   * A ⌘- or Ctrl-drag may open a second panel of it, each with its own state, even when opening it again shows the open
   * one. Default: when it has a `body` (drawn per panel); a kind the host draws from one shared state leaves it off.
   */
  readonly copies?: boolean
}

/**
 * The key that makes a panel of `kind` the same panel as another (a thread tab by its thread id): the value of the kind's
 * `instanceKey` param, else of its first declared param. `undefined`: no key, so opening it always makes a new panel (a
 * New thread tab, whose thread id is still empty).
 */
const instanceKeyOf = (kind: Pick<PanelKind, 'instanceKey' | 'params'> | undefined, params: Params): string | undefined => {
  const value = params[kind?.instanceKey ?? kind?.params?.[0] ?? '']
  return typeof value === 'string' && value !== '' ? value : undefined
}

/**
 * An item in a named slot: the contribution's own fields (`slot`, `id`, `title`, its icon and `before`/`after`/`rank`)
 * plus its body, or the page command it runs (a `Command` source): the host draws a command item as its own control, so
 * the layout's own slots leave it out.
 */
export type SlotItem<R = never> = Contributing<'SlotItem'> &
  ({ readonly body: () => Promise<Body<R>>; readonly command?: undefined } | { readonly command: Omit<SlotCommand, '_tag'>; readonly body?: undefined })

/** A Settings page as its list reads it: the contribution's fields, without its source (its body is a slot item). */
type SettingsSectionEntry = Contributing<'SettingsSection'>

/** The slot a Settings page's body registers in, under the page's own id. */
export const settingsSectionSlot = 'settings.sections'

export interface Registry<R = never> {
  readonly registerKind: (kind: PanelKind<R>) => () => void
  readonly registerSlotItem: (item: SlotItem<R>) => () => void
  /**
   * Leaves a slot item out of `slotItems` until it is registered again (the next connection): its body has nothing to
   * show this page, such as a read this page's credential is not exposed to.
   */
  readonly hideSlotItem: (key: string) => void
  /** The kinds, each under the name the person gave it (`rename`), else its plugin's. */
  readonly kinds: () => ReadonlyArray<PanelKind<R>>
  readonly kind: (id: string) => PanelKind<R> | undefined
  /**
   * The person's names for kinds (`web.panelNames`), replacing the last ones: every surface reading `kind`/`kinds` (the
   * rail, the tabs, the palette) draws them. A name for a kind nobody registered waits for it.
   */
  readonly rename: (names: Readonly<Record<string, string>>) => void
  /** A kind's own title, as its plugin declares it, whatever the person renamed it to. */
  readonly declaredTitle: (id: string) => string | undefined
  /**
   * A slot's items, unordered: `orderContributions` (with the view) applies their `before`/`after`. The same array until
   * something registers, unless an item in it stands in for a control (`unlessServed`).
   */
  readonly slotItems: (slot: string) => ReadonlyArray<SlotItem<R>>
  /** The slot whose item claims a message of only this text (`SlotItem.fromText`). */
  readonly slotOfText: (text: string) => string | undefined
  /** How the timeline draws a tool's row (`ToolView`), registered by the plugin that owns the tool. */
  readonly registerToolView: (view: ToolView) => () => void
  readonly toolView: (tool: string) => ToolView | undefined
  /** A plugin's typed page command (`PageCommand`): data the shell's palette and page tools list beside its own. */
  readonly registerPageCommand: (command: PageCommand) => () => void
  readonly pageCommands: () => ReadonlyArray<PageCommand>
  /** A plugin's composer command (`ComposerCommand`), found by its `/` name when a message box sends one with words. */
  readonly registerComposerCommand: (command: ComposerCommand) => () => void
  readonly composerCommand: (slash: string) => ComposerCommand | undefined
  /** A plugin's context menu entry (`MenuItem`): data the menus it names read when they open. */
  readonly registerMenuItem: (item: MenuItem) => () => void
  readonly menuItems: () => ReadonlyArray<MenuItem>
  /** A plugin's walkthrough (`Walkthrough`): short steps over a panel kind's controls, started from the palette. */
  readonly registerWalkthrough: (walkthrough: Walkthrough) => () => void
  readonly walkthroughs: () => ReadonlyArray<Walkthrough>
  /** A plugin's `PathOpener`: what a file path an answer links to opens with. */
  readonly registerPathOpener: (opener: PathOpener) => () => void
  readonly pathOpeners: () => ReadonlyArray<PathOpener>
  /** A plugin's `CodeBlockAction`: a button in the bar of the fenced code blocks of its languages. */
  readonly registerCodeBlockAction: (action: CodeBlockAction) => () => void
  readonly codeBlockActions: () => ReadonlyArray<CodeBlockAction>
  /** A plugin's `ApprovalView`: the answers a run waiting on its tool offers instead of Approve and Reject. */
  readonly registerApprovalView: (view: ApprovalView) => () => void
  readonly approvalViews: () => ReadonlyArray<ApprovalView>
  /** A plugin's row kind (`RowKind`): what a focused list row stands for, so Mod+. lists its actions. */
  readonly registerRowKind: (kind: RowKind) => () => void
  readonly rowKinds: () => ReadonlyArray<RowKind>
  /**
   * A plugin's Settings page (`SettingsSection`): its list entry as data, while its body loads as the `settings.sections`
   * slot item of the same id.
   */
  readonly registerSettingsSection: (section: SettingsSectionEntry) => () => void
  readonly settingsSections: () => ReadonlyArray<SettingsSectionEntry>
  /** Loads a kind's or a slot item's body once; concurrent calls share one load, a failed load is retried next time. */
  readonly load: (key: string) => Promise<Body<R> | undefined>
  /** The last body that loaded for the key: after a registration change, the previous one until its replacement loaded. */
  readonly loaded: (key: string) => Body<R> | undefined
  /** Whether the key was registered again since its body loaded, so `load` has a next body to make. */
  readonly stale: (key: string) => boolean
  /**
   * Asks the key's registration for its body again (a new build of its code is served): the drawn body stays until the
   * next one loaded, as after a registration change. A key with no loaded body has nothing to swap.
   */
  readonly reload: (key: string) => void
  /**
   * Under `notre serve --hot` only (`import.meta.env.NOTRECODE_HOT`): the drawn instances' Models, so the next body a `reload`
   * loads starts from them. Every other build has none and drops the code that would read it.
   */
  readonly carry: ModelCarry | undefined
  /** Restores the scroll offsets captured before a reload, once the swapped body has mounted. */
  readonly restoreScrolls: () => void
  /**
   * Runs `change` and tells the listeners once after it, if it changed anything, also when it throws. Each registration is
   * readable at once, as outside a batch.
   */
  readonly batch: (change: () => void) => void
  /** Increments on every registration change; `subscribe` calls back after each, or after the `batch` it is in. */
  readonly version: () => number
  readonly subscribe: (listener: () => void) => () => void
}

/**
 * A panel of `kind` on `params` may get a second instance with its own state (a ⌘-drag, Open another in a tab): its kind
 * `copies`, and no key ties it to one thing (a thread keeps one tab).
 */
const copiable = <R>(kind: PanelKind<R> | undefined, params: Params): boolean =>
  kind !== undefined && (kind.copies ?? (kind.body !== undefined || kind.multiple !== false)) && instanceKeyOf(kind, params) === undefined

/** What a body's events and a kind's params mean to the layout: navigation, a title, an instance key. */
export class Bodies {
  static readonly panelRequestOf = panelRequestOf
  static readonly panelChangeOf = panelChangeOf
  static readonly alertOf = alertOf
  static readonly closePromptOf = closePromptOf
  static readonly instanceKeyOf = instanceKeyOf
  static readonly copiable = copiable
}

/**
 * `servesAny` answers whether the page serves any of some operation ids. The shell passes its page's operations
 * (`pageOperations.servesAny`), so a stand-in whose plugin's own control is served (`SlotItem.unlessServed`) is no item of
 * the slot and its body never loads; the layout's eager bundle reads no page state of its own for it. Absent: every item
 * stays.
 */
export const createRegistry = <R = never>(options: { readonly servesAny?: (ids: ReadonlyArray<string>) => boolean } = {}): Registry<R> => {
  const kinds = new Map<string, PanelKind<R>>()
  const items = new Map<string, SlotItem<R>>()
  const toolViews = new Map<string, ToolView>()
  const pageCommands = new Map<string, PageCommand>()
  const composerCommands = new Map<string, ComposerCommand>()
  const menuItems = new Map<string, MenuItem>()
  const walkthroughs = new Map<string, Walkthrough>()
  const pathOpeners = new Map<string, PathOpener>()
  const codeBlockActions = new Map<string, CodeBlockAction>()
  const approvalViews = new Map<string, ApprovalView>()
  const rowKinds = new Map<string, RowKind>()
  const settingsSections = new Map<string, SettingsSectionEntry>()
  const bodies = new Map<string, Body<R>>()
  const stale = new Set<string>()
  const hidden = new Set<string>()
  const pending = new Map<string, { readonly loader: () => Promise<Body<R>>; readonly loading: Promise<Body<R> | undefined> }>()
  const listeners = new Set<() => void>()
  const scrolls = makeScrollKeeper()
  const carry = import.meta.env.NOTRECODE_HOT ? makeModelCarry({ onRestarted: () => changed() }) : undefined
  const names = new Map<string, string>()
  /** One renamed copy per kind registration and name, so a caller comparing kinds by identity sees one per rename. */
  const renamed = new WeakMap<PanelKind<R>, PanelKind<R>>()
  const named = (kind: PanelKind<R>): PanelKind<R> => {
    const name = names.get(kind.id)
    if (name === undefined || name === kind.title) return kind
    const known = renamed.get(kind)
    if (known?.title === name) return known
    const copy = { ...kind, title: name }
    renamed.set(kind, copy)
    return copy
  }
  let version = 0
  /** Each slot's items until the next change: every row a list draws reads its slots, on every draw. */
  const heldBySlot = new Map<string, ReadonlyArray<SlotItem<R>>>()
  /** The items that claim messages by their text (`fromText`), until the next change. */
  let claims: ReadonlyArray<{ readonly slot: string; readonly pattern: RegExp }> | undefined
  let batching = false
  /** The batch changed something its listeners have not heard of. */
  let untold = false
  const tell = () => {
    for (const listener of listeners) listener()
  }
  const changed = () => {
    version++
    heldBySlot.clear()
    claims = undefined
    if (batching) untold = true
    else tell()
  }
  const batch = (change: () => void) => {
    // Inside another batch: the outer one tells.
    if (batching) return change()
    batching = true
    try {
      change()
    } finally {
      batching = false
      if (untold) {
        untold = false
        tell()
      }
    }
  }
  const loaderOf = (key: string) => (key.startsWith('slot:') ? items.get(key)?.body : kinds.get(key)?.body)
  const register = <T>(registered: Map<string, T>, key: string, value: T) => {
    registered.set(key, value)
    hidden.delete(key)
    // A registration replaced: the body drawn now stays until the next one loaded (make-before-break).
    if (bodies.has(key)) stale.add(key)
    changed()
    return () => {
      if (registered.get(key) !== value) return
      registered.delete(key)
      bodies.delete(key)
      stale.delete(key)
      changed()
    }
  }
  const kindOf = (id: string) => kinds.get(id) ?? [...kinds.values()].find(kind => kind.aliases?.includes(id))
  const load = (key: string): Promise<Body<R> | undefined> => {
    const ready = bodies.get(key)
    if (ready !== undefined && !stale.has(key)) return Promise.resolve(ready)
    const loader = loaderOf(key)
    if (loader === undefined) return Promise.resolve(undefined)
    const running = pending.get(key)
    if (running?.loader === loader) return running.loading
    const settle = () => {
      if (pending.get(key)?.loader === loader) pending.delete(key)
    }
    const loading = loader()
      .finally(settle)
      .then(body => {
        // Registered again while this body loaded: the body to keep is the current registration's, or the layout
        // would count the key as loaded with nothing stored under it and draw its placeholder for good.
        if (loaderOf(key) !== loader) return load(key)
        bodies.set(key, body)
        stale.delete(key)
        return body
      })
    pending.set(key, { loader, loading })
    return loading
  }
  return {
    registerKind: kind => register(kinds, kind.id, kind),
    registerSlotItem: item => register(items, slotItemKey(item), item),
    hideSlotItem: key => {
      if (hidden.has(key) || !items.has(key)) return
      hidden.add(key)
      changed()
    },
    kinds: () => [...kinds.values()].map(named),
    kind: id => {
      const kind = kindOf(id)
      return kind === undefined ? undefined : named(kind)
    },
    rename: next => {
      const entries = Object.entries(next)
      if (entries.length === names.size && entries.every(([id, name]) => names.get(id) === name)) return
      names.clear()
      for (const [id, name] of entries) names.set(id, name)
      changed()
    },
    declaredTitle: id => kindOf(id)?.title,
    slotItems: slot => {
      const held = heldBySlot.get(slot) ?? [...items.values()].filter(item => item.slot === slot && !hidden.has(slotItemKey(item)))
      heldBySlot.set(slot, held)
      // What the page serves changes without a registration, so a stand-in is asked about on every read.
      return held.some(item => item.unlessServed !== undefined)
        ? held.filter(item => item.unlessServed === undefined || options.servesAny?.(item.unlessServed) !== true)
        : held
    },
    slotOfText: text => {
      claims ??= [...items.values()].flatMap(item =>
        item.fromText === undefined || hidden.has(slotItemKey(item)) ? [] : [{ slot: item.slot, pattern: new RegExp(item.fromText, 'u') }],
      )
      return claims.find(claim => claim.pattern.test(text))?.slot
    },
    // A view has no body to load: registering it again replaces the data, and the rows draw it on their next pass.
    registerToolView: view => register(toolViews, view.tool, view),
    toolView: tool => toolViews.get(tool),
    // A command has no body either: the shell builds its action from the data each time it lists the page's commands.
    registerPageCommand: command => register(pageCommands, command.id, command),
    pageCommands: () => [...pageCommands.values()],
    registerComposerCommand: command => register(composerCommands, command.slash, command),
    composerCommand: slash => composerCommands.get(slash),
    registerMenuItem: item => register(menuItems, `${item.plugin}:${item.id}`, item),
    menuItems: () => [...menuItems.values()],
    registerWalkthrough: walkthrough => register(walkthroughs, `${walkthrough.plugin}:${walkthrough.id}`, walkthrough),
    walkthroughs: () => [...walkthroughs.values()],
    registerPathOpener: opener => register(pathOpeners, `${opener.plugin}:${opener.id}`, opener),
    pathOpeners: () => [...pathOpeners.values()],
    registerCodeBlockAction: action => register(codeBlockActions, `${action.plugin}:${action.id}`, action),
    codeBlockActions: () => [...codeBlockActions.values()],
    registerApprovalView: view => register(approvalViews, view.id, view),
    approvalViews: () => [...approvalViews.values()],
    registerRowKind: kind => register(rowKinds, `${kind.plugin}:${kind.id}`, kind),
    rowKinds: () => [...rowKinds.values()],
    registerSettingsSection: section => register(settingsSections, section.id, section),
    settingsSections: () => [...settingsSections.values()],
    load,
    loaded: key => bodies.get(key),
    stale: key => stale.has(key),
    reload: key => {
      if (!bodies.has(key)) return
      scrolls.capture(key)
      stale.add(key)
      if (import.meta.env.NOTRECODE_HOT) carry?.forget(key)
      changed()
    },
    carry,
    restoreScrolls: scrolls.restore,
    batch,
    version: () => version,
    subscribe: listener => {
      listeners.add(listener)
      return () => listeners.delete(listener)
    },
  }
}
