import { Command, Subscription } from '@effect/ui'
import { Duration, Effect, Layer, Match, Queue, Record, Schema, Stream } from 'effect'
import { stepGesture } from '../gesture.ts'
import { type GestureState, idleGesture, type PanelSource } from '../gesture-schema.ts'
import {
  documentVersion,
  LayoutDocument,
  Layouts,
  Rail,
  Rails,
  type DockSide,
  type DropTarget,
  emptyLayout,
  type Layout,
  minimumFraction,
  type Panel,
  type SplitNode,
} from '@notrecode/runtime-contracts/layout'
import { describe, LayoutStore, type LayoutStoreFailure } from '../store.ts'
import { Bodies, type Registry } from './body.ts'
import { type GroupAction, type KeyCommand, LayoutMessage, type LayoutModel, layoutsMenu, mountOf, sameParams } from './model.ts'

/** The preset's `phone` condition: below it the layout shows one panel at a time. */
const phoneQuery = '(max-width: 767px)'

/** Scrolls a control into view with the chunk that measures it; a chunk that does not load leaves the scroll where it is. */
const revealInside = (element: HTMLElement) =>
  Effect.tryPromise(() => import('../reveal.ts')).pipe(
    Effect.map(reveal => reveal.revealInside(element)),
    Effect.ignore,
  )

/**
 * Moves DOM focus to a selector; exported so a test can resolve the focus a tab activation runs. The control is
 * scrolled into view by hand (`preventScroll`): the browser's own reveal scrolls every ancestor, the page included.
 */
export const FocusSelector = Command.make(
  'FocusSelector',
  { args: { selector: Schema.String, opened: Schema.optionalKey(Schema.String) } },
  ({ selector, opened }) =>
    Effect.gen(function* () {
      const body = opened === undefined ? null : document.querySelector(`[data-wb-body="${opened}"]`)
      // A view that took the focus as it drew (the launcher's search, cached after its first tab) keeps it.
      if (body?.contains(document.activeElement) === true) return LayoutMessage.FocusedElement()
      const element = document.querySelector(selector)
      if (element instanceof HTMLElement) {
        element.focus({ preventScroll: true })
        yield* revealInside(element)
      }
      if (opened === undefined || !(element instanceof HTMLElement)) return LayoutMessage.FocusedElement()
      const firstField = yield* Effect.promise(() => import('../first-field.ts'))
      yield* firstField.focusFirstField({ panel: opened, tab: element })

      return LayoutMessage.FocusedElement()
    }),
)

/** Brings a control into view without taking the focus: a narrower window moves a strip's edge, not the keyboard. */
const RevealSelector = Command.make('RevealSelector', { args: { selector: Schema.String } }, ({ selector }) =>
  Effect.gen(function* () {
    const element = document.querySelector(selector)
    if (element instanceof HTMLElement) yield* revealInside(element)

    return LayoutMessage.FocusedElement()
  }),
)

/**
 * The words for a store failure, per command: what failed, in the store's own words, then what the layout does now. A
 * store fails with a typed error, not prose, so a caller can `catchTag` one and the sentence lives here once instead of
 * in each store (`store.ts`, `browser-store.ts`); the two share it, so a dropped connection and a full quota read alike.
 */
export const storeNotices = {
  load: (error: LayoutStoreFailure) => `${describe(error)}. Showing the default layout.`,
  save: (error: LayoutStoreFailure) => `The layout was not saved: ${describe(error)}. It saves again with your next change.`,
  presetList: (error: LayoutStoreFailure) => `Presets are unavailable: ${describe(error)}. Reopen the menu.`,
  presetGet: (error: LayoutStoreFailure, name: string) => `The layout ${name} was not applied: ${describe(error)}. Nothing moved.`,
  presetSave: (error: LayoutStoreFailure, name: string) => `The layout was not saved as ${name}: ${describe(error)}. Try another name.`,
  presetLeave: (error: LayoutStoreFailure, name: string) =>
    `The layout ${name} was not saved before switching: ${describe(error)}. Nothing moved; switch again.`,
  presetRename: (error: LayoutStoreFailure, name: string) => `The layout ${name} was not renamed: ${describe(error)}. Its old name still works.`,
  presetRemove: (error: LayoutStoreFailure, name: string) => `The layout ${name} was not deleted: ${describe(error)}. Try again from the layout chip.`,
}

export class LoadLayout extends Command.Service<LoadLayout>()('notrecode/docklayout/LoadLayout', { args: {}, success: LayoutMessage }) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const store = yield* LayoutStore

      return () =>
        store.load.pipe(
          Effect.map(document => LayoutMessage.Restored({ document, notice: '' })),
          Effect.catch(error => Effect.succeed(LayoutMessage.Restored({ document: null, notice: storeNotices.load(error) }))),
        )
    }),
  )
}

export class SaveLayout extends Command.Service<SaveLayout>()('notrecode/docklayout/SaveLayout', {
  args: { revision: Schema.Int, document: LayoutDocument },
  success: LayoutMessage,
}) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const store = yield* LayoutStore

      return ({ revision, document }: { readonly revision: number; readonly document: LayoutDocument }) =>
        store.save(document).pipe(
          Effect.as(LayoutMessage.Saved({ revision })),
          Effect.catch(error => Effect.succeed(LayoutMessage.SaveFailed({ message: storeNotices.save(error) }))),
        )
    }),
  )
}

/** The layouts menu's name field, focused as the form opens (Save as new layout…, Rename…). */
const presetNameField = '[data-wb-preset-name]'

const noPresets = 'This page keeps no named layouts.'

/** Saved layouts in name order: the menu lists them so, and Ctrl+Alt+1…9 counts them so. */
export const byName = <P extends { readonly name: string }>(presets: ReadonlyArray<P>) => presets.toSorted((a, b) => a.name.localeCompare(b.name))

export class LoadPresets extends Command.Service<LoadPresets>()('notrecode/docklayout/LoadPresets', { args: {}, success: LayoutMessage }) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const store = yield* LayoutStore

      return () => {
        if (store.presets === undefined) return Effect.succeed(LayoutMessage.LoadedPresets({ presets: [] }))
        return store.presets.list.pipe(
          Effect.map(presets =>
            LayoutMessage.LoadedPresets({
              presets: byName(presets).map(preset =>
                preset.shape === undefined ? { name: preset.name, panels: preset.panels } : { name: preset.name, panels: preset.panels, shape: preset.shape },
              ),
            }),
          ),
          Effect.catch(error => Effect.succeed(LayoutMessage.PresetDone({ notice: storeNotices.presetList(error) }))),
        )
      }
    }),
  )
}

export class SavePreset extends Command.Service<SavePreset>()('notrecode/docklayout/SavePreset', {
  args: { name: Schema.String, document: LayoutDocument },
  success: LayoutMessage,
}) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const store = yield* LayoutStore

      return ({ name, document }: { readonly name: string; readonly document: LayoutDocument }) => {
        if (store.presets === undefined) return Effect.succeed(LayoutMessage.PresetDone({ notice: noPresets }))
        return store.presets.save(name, document).pipe(
          Effect.as(LayoutMessage.PresetDone({ notice: '' })),
          Effect.catch(error => Effect.succeed(LayoutMessage.PresetDone({ notice: storeNotices.presetSave(error, name) }))),
        )
      }
    }),
  )
}

/** The named layout a switch leaves, with the arrangement to keep in it. */
const Leave = Schema.Struct({ name: Schema.String, document: LayoutDocument })

export class ApplyPreset extends Command.Service<ApplyPreset>()('notrecode/docklayout/ApplyPreset', {
  args: { name: Schema.String, index: Schema.optionalKey(Schema.Int), leave: Schema.optionalKey(Leave) },
  success: LayoutMessage,
}) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const store = yield* LayoutStore

      return (args: { readonly name: string; readonly index?: number; readonly leave?: typeof Leave.Type }) =>
        Effect.gen(function* () {
          const presets = store.presets
          if (presets === undefined) return LayoutMessage.PresetDone({ notice: noPresets })
          // Saved before the next one is read: switching back to the layout left finds what was left in it.
          const left = args.leave
          if (left !== undefined) {
            const unsaved = yield* presets.save(left.name, left.document).pipe(
              Effect.as(undefined),
              Effect.catch(error => Effect.succeed(storeNotices.presetLeave(error, left.name))),
            )
            if (unsaved !== undefined) return LayoutMessage.PresetDone({ notice: unsaved })
          }
          // By place: the nth saved layout in name order, or why there is none.
          const name = args.index === undefined ? args.name : (byName(yield* presets.list)[args.index - 1]?.name ?? '')

          if (name === '') return LayoutMessage.PresetDone({ notice: `No saved layout ${args.index ?? ''}: save one with the layout chip in the status bar.` })
          return LayoutMessage.AppliedDocument({ document: yield* presets.get(name), preset: name })
        }).pipe(Effect.catch(error => Effect.succeed(LayoutMessage.PresetDone({ notice: storeNotices.presetGet(error, args.name) }))))
    }),
  )
}

/** Rename…: saved under the new name first, then the old name removed, so a failure in between loses nothing. */
export class RenamePreset extends Command.Service<RenamePreset>()('notrecode/docklayout/RenamePreset', {
  args: { from: Schema.String, to: Schema.String },
  success: LayoutMessage,
}) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const store = yield* LayoutStore

      return ({ from, to }: { readonly from: string; readonly to: string }) => {
        const presets = store.presets
        if (presets === undefined) return Effect.succeed(LayoutMessage.PresetDone({ notice: noPresets }))
        return presets.get(from).pipe(
          Effect.flatMap(document => presets.save(to, document)),
          Effect.andThen(presets.remove(from)),
          Effect.as(LayoutMessage.PresetDone({ notice: '' })),
          Effect.catch(error => Effect.succeed(LayoutMessage.PresetDone({ notice: storeNotices.presetRename(error, from) }))),
        )
      }
    }),
  )
}

export class RemovePreset extends Command.Service<RemovePreset>()('notrecode/docklayout/RemovePreset', {
  args: { name: Schema.String },
  success: LayoutMessage,
}) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const store = yield* LayoutStore

      return ({ name }: { readonly name: string }) => {
        if (store.presets === undefined) return Effect.succeed(LayoutMessage.PresetDone({ notice: noPresets }))
        return store.presets.remove(name).pipe(
          Effect.as(LayoutMessage.PresetDone({ notice: '' })),
          Effect.catch(error => Effect.succeed(LayoutMessage.PresetDone({ notice: storeNotices.presetRemove(error, name) }))),
        )
      }
    }),
  )
}

/** The store Commands' implementations over the page's `LayoutStore`, for the root to provide. */
export const layoutCommands = Layer.mergeAll(
  LoadLayout.layer,
  SaveLayout.layer,
  LoadPresets.layer,
  SavePreset.layer,
  ApplyPreset.layer,
  RenamePreset.layer,
  RemovePreset.layer,
)

type LayoutCommands = LoadLayout | SaveLayout | LoadPresets | SavePreset | ApplyPreset | RenamePreset | RemovePreset

export interface LayoutStep {
  readonly model: LayoutModel
  readonly commands: ReadonlyArray<Command.Command<LayoutMessage, LayoutCommands>>
}

/** The persisted document: a body keeps its own state, so the layout writes none. */
/** What a preset holds: the arrangement alone. */
const documentOf = (model: { readonly layout: Layout }): LayoutDocument => ({ version: documentVersion, layout: model.layout, states: {} })
/** What a device saves: the arrangement and the named layout it shows. */
const deviceDocumentOf = (model: { readonly layout: Layout; readonly preset: string | null }): LayoutDocument =>
  model.preset === null ? documentOf(model) : { ...documentOf(model), preset: model.preset }

/** What stands for a panel on the page: its tab in a strip or a rail, or its body on a phone, which draws no tabs. */
const tabSelector = (panel: string, phone: boolean) => (phone ? `[data-wb-body="${panel}"]` : `[data-wb-tab="${panel}"]`)

/** The focus an open runs: the panel's tab, then on a desktop the view's first field once drawn (a phone's keyboard would cover it). */
const focusOpened = (panel: string, phone: boolean, reopen = false) =>
  FocusSelector.make({
    selector: tabSelector(panel, phone),
    ...(!phone || reopen ? { opened: panel } : {}),
  })

/**
 * A dock's width resize and its stacked groups' resize ride the splitter gesture under negative paths, so the FSM needs
 * no second resize state.
 */
const dockPath = { left: [-1], right: [-2] } as const
const dockStackPath = { left: [-3], right: [-4] } as const
const bottomPath = [-5] as const
const isBottomPath = (path: ReadonlyArray<number>) => path[0] === bottomPath[0]
const sideOfPath = (path: ReadonlyArray<number>, paths: { readonly left: readonly [number]; readonly right: readonly [number] }): DockSide | undefined => {
  if (path[0] === paths.left[0]) return 'left'
  return path[0] === paths.right[0] ? 'right' : undefined
}
const dockOfPath = (path: ReadonlyArray<number>) => sideOfPath(path, dockPath)
const dockStackOfPath = (path: ReadonlyArray<number>) => sideOfPath(path, dockStackPath)

const callbackStream = <A>(register: (emit: (value: A) => void) => () => void): Stream.Stream<A> =>
  Stream.callback<A>(queue =>
    Effect.gen(function* () {
      yield* Effect.acquireRelease(
        Effect.sync(() => register(value => Queue.offerUnsafe(queue, value))),
        unregister => Effect.sync(unregister),
      )
      return yield* Effect.never
    }),
  )

const mediaChanges = (query: string) =>
  callbackStream<boolean>(emit => {
    const list = window.matchMedia(query)
    const listener = (event: MediaQueryListEvent) => emit(event.matches)
    emit(list.matches)
    list.addEventListener('change', listener)
    return () => list.removeEventListener('change', listener)
  })

/**
 * A press anywhere in an unfocused group focuses it (VS Code's editor groups), from the document's capture phase: Effect UI
 * hands a press only to the innermost element with a handler, so a group's own `pointerdown` never hears a press on a
 * body that has one (a thread's timeline), and the page kept following the thread focused before. This stream reaches
 * the update after the click that follows the press, so the press carries the opens drawn when it landed: a sidebar row
 * whose click opened a tab left the focus, and the address, on the sidebar.
 */
const groupPresses = callbackStream<{ readonly group: string; readonly opens: number }>(emit => {
  const listener = (event: PointerEvent) => {
    const group = event.target instanceof Element ? event.target.closest('[data-wb-group][data-active-group="false"]') : null
    const id = group?.getAttribute('data-wb-group')
    // `-1`: drawn outside the layout's root, so no count to compare; the press focuses as before.
    const opens = Number(group?.closest('[data-wb-opens]')?.getAttribute('data-wb-opens') ?? -1)
    if (typeof id === 'string' && id !== '') emit({ group: id, opens })
  }
  document.addEventListener('pointerdown', listener, true)
  return () => document.removeEventListener('pointerdown', listener, true)
})

const editable = (target: EventTarget | null) =>
  target instanceof HTMLElement &&
  (target.isContentEditable || target.closest('input, textarea, select, [contenteditable=""], [contenteditable="true"]') !== null)

/**
 * The layout's keyboard commands, from the document: never while typing in a field (the composer keeps Enter,
 * ⌘Enter and Escape), never on ⌘ (⌘K stays the shell's). Escape closes an open layout menu. The listener is on from
 * the start while the key table loads lazily: a press made before the table arrives waits for it instead of being lost.
 */
const keyCommands = (dependencies: { readonly menuOpen: boolean; readonly zen: boolean; readonly closing: boolean }): Stream.Stream<LayoutMessage> =>
  Stream.callback<LayoutMessage>(queue =>
    Effect.gen(function* () {
      const early: Array<KeyboardEvent> = []
      let keys: typeof import('../keys.ts') | undefined
      const emit = (message: LayoutMessage) => Queue.offerUnsafe(queue, message)
      const listener = (event: KeyboardEvent) => {
        if (event.defaultPrevented || editable(event.target)) return
        if (event.key === 'Escape' && dependencies.closing) {
          event.preventDefault()
          emit(LayoutMessage.CancelledClose())
          return
        }
        if (event.key === 'Escape' && dependencies.zen && !dependencies.menuOpen) {
          event.preventDefault()
          emit(LayoutMessage.Pressed({ command: 'zen' }))
          return
        }
        if (event.key === 'Escape' && dependencies.menuOpen) {
          event.preventDefault()
          emit(LayoutMessage.ToggledMenu({ menu: null }))
          return
        }
        if (keys === undefined) {
          early.push(event)
          return
        }
        const command = keys.commandFor(event.code, event)
        const index = keys.KeyHints.layoutIndex(event.code, event)
        if (command === undefined && index === undefined) return
        event.preventDefault()
        emit(command === undefined ? LayoutMessage.ChosePreset({ name: '', index: index ?? 1 }) : LayoutMessage.Pressed({ command }))
      }
      yield* Effect.acquireRelease(
        Effect.sync(() => document.addEventListener('keydown', listener)),
        () => Effect.sync(() => document.removeEventListener('keydown', listener)),
      )
      keys = yield* Effect.promise(() => import('../keys.ts'))
      for (const event of early) listener(event)
      return yield* Effect.never
    }),
  )

/**
 * Pointer events while a gesture runs; the drop-target reading loads with the first gesture. The listeners attach
 * before it loads, so a first drag's moves wait for it, in order with the release, instead of landing before anything
 * listens.
 */
const pointerMessages = (dependencies: { readonly value: GestureState; readonly path: string }): Stream.Stream<LayoutMessage> => {
  if (dependencies.value === 'idle') return Stream.empty
  const path = dependencies.path === '' ? [] : dependencies.path.split('.').map(Number)
  const tracking = dependencies.value === 'pressed' || dependencies.value === 'dragging'
  const loadDom = Effect.promise(() => import('../dom.ts'))
  const moved = (event: PointerEvent) =>
    loadDom.pipe(
      Effect.map(dom => {
        const size = dom.LayoutDom.rootSize()
        const dockReach = dependencies.value === 'resizing' ? dom.LayoutDom.dockReach(path) : undefined
        return LayoutMessage.PointerMoved({
          x: event.clientX,
          y: event.clientY,
          target: tracking ? dom.LayoutDom.dropTargetAt(event.clientX, event.clientY) : null,
          extent: dependencies.value === 'resizing' ? dom.LayoutDom.branchExtent(path) : 0,
          width: size.width,
          height: size.height,
          copy: tracking && dom.LayoutDom.copyHeld(event),
          ...(dockReach === undefined ? {} : { dockReach }),
        })
      }),
    )
  const copyKeys = Stream.merge(Stream.fromEventListener<KeyboardEvent>(document, 'keydown'), Stream.fromEventListener<KeyboardEvent>(document, 'keyup')).pipe(
    Stream.filter(event => tracking && (event.key === 'Meta' || event.key === 'Control')),
    Stream.map(event => Effect.map(loadDom, loaded => LayoutMessage.ChangedDragCopy({ copy: loaded.LayoutDom.copyHeld(event) }))),
  )
  // These listeners attach once the press reached the layout, which a quick click's pointerup can beat: a move with no
  // button held, or the click itself, ends a press that never became a drag.
  const released = (event: PointerEvent) => dependencies.value === 'pressed' && event.buttons === 0
  const moves = Stream.fromEventListener<PointerEvent>(document, 'pointermove').pipe(
    Stream.map(event => (released(event) ? Effect.succeed(LayoutMessage.PointerReleased()) : moved(event))),
  )
  const clicks = Stream.fromEventListener(document, 'click').pipe(Stream.filter(() => dependencies.value === 'pressed'))
  const releases = Stream.mergeAll([Stream.fromEventListener(document, 'pointerup'), Stream.fromEventListener(window, 'blur'), clicks], {
    concurrency: 3,
  }).pipe(Stream.map(() => Effect.succeed(LayoutMessage.PointerReleased())))
  const cancels = Stream.merge(
    Stream.fromEventListener(document, 'pointercancel'),
    Stream.fromEventListener<KeyboardEvent>(document, 'keydown').pipe(Stream.filter(event => event.key === 'Escape')),
  ).pipe(Stream.map(() => Effect.succeed(LayoutMessage.GestureCancelled())))
  const streams: ReadonlyArray<Stream.Stream<Effect.Effect<LayoutMessage>>> = [moves, releases, cancels, copyKeys]
  return Stream.mergeAll(streams, { concurrency: streams.length }).pipe(Stream.mapEffect(message => message))
}

/**
 * Zen stays while its panel is open and the shown panel is it or unchanged (a retargeted thread); opening or showing
 * another panel leaves it.
 */
const stillZen = (model: LayoutModel, layout: Layout): string | null => {
  if (model.zen === null || layout.panels[model.zen] === undefined) return null
  const shown = Layouts.activePanel(layout)?.id
  return shown === model.zen || shown === Layouts.activePanel(model.layout)?.id ? model.zen : null
}

/** The shown panel goes first, after the one shown before it, so a first switch already has a way back; closed ones drop. */
const remember = (recent: ReadonlyArray<string>, before: string | undefined, after: string | undefined, layout: Layout) =>
  [after, before, ...recent]
    .filter((id): id is string => id !== undefined && layout.panels[id] !== undefined)
    .filter((id, index, all) => all.indexOf(id) === index)
    .slice(0, 16)

const branchAt = (root: SplitNode | null, path: ReadonlyArray<number>) => {
  const node = path.reduce<SplitNode | null>((current, index) => (current?._tag === 'Branch' ? (current.children[index]?.node ?? null) : null), root)
  return node?._tag === 'Branch' ? node : undefined
}

const branchSizes = (layout: Layout, path: ReadonlyArray<number>): ReadonlyArray<number> => branchAt(layout.root, path)?.children.map(child => child.size) ?? []

/**
 * A panel the person cannot see now: a background tab, or one in the hidden bottom panel or a collapsed side dock. A
 * closed panel is out of sight too, but nothing marks it (`alerts` keeps open panels only).
 */
const outOfSight = (layout: Layout, panel: string): boolean => {
  const group = Object.values(layout.groups).find(each => each.panels.includes(panel))
  if (group === undefined) return false
  if (group.active !== panel) return true
  const bottom = Layouts.bottomOf(layout)
  if (bottom.group === group.id) return bottom.collapsed
  const docks = Layouts.docksOf(layout)
  return [docks.left, docks.right].some(dock => dock.group === group.id && dock.collapsed)
}

/** The menu key of a rail folder's popover: `folder:<folder id>`. */
const folderMenu = 'folder:'

/** A rail folder's stored name (`''` until renamed), or `undefined` when no dock holds the folder. */
const folderName = (layout: Layout, folder: string): string | undefined => {
  const docks = Layouts.docksOf(layout)
  return [...Rail.foldersOf(docks.left), ...Rail.foldersOf(docks.right)].find(each => each.id === folder)?.name
}

/** A panel dragged in from outside and where it would land. */
export interface SourceDrop {
  readonly source: PanelSource
  readonly to: DropTarget
}

/**
 * The outside panel `message` drops, and where: a release while one is dragged over a target. A host reads it before
 * handing the message on, to open the panel through its own command; the layout alone opens it the same way.
 */
const droppedSource = (model: LayoutModel, message: LayoutMessage): SourceDrop | undefined => {
  const context = model.gesture.context
  if (message._tag !== 'PointerReleased' || model.gesture.value !== 'dragging' || context.source === null || context.target === null) return undefined
  return { source: context.source, to: context.target }
}

/** The `OpenedPanel` a drop is: a new tab at the target, or the open instance moved there. */
const openingAt = (drop: SourceDrop): Opened => {
  const fields = { kind: drop.source.kind, params: drop.source.params, to: drop.to, move: true }
  return LayoutMessage.OpenedPanel(drop.source.title === undefined ? fields : { ...fields, title: drop.source.title })
}

export interface LayoutPartOptions<R> {
  readonly registry: Registry<R>
  /** What a device with no saved layout (and Reset) shows. Default: nothing open. */
  readonly defaultDocument?: () => LayoutDocument
  /** Milliseconds a change waits before it is saved; later changes restart the wait. Default 400. */
  readonly saveDelay?: number
  /** Every restored or applied layout passes through it before it is shown (see `LayoutOptions.upgrade`). */
  readonly upgrade?: (layout: Layout) => Layout
  /**
   * What a strip's `+` opens in its group (`RequestedNewTab`), read at each press so a plugin registered after boot (the
   * launcher of views) is offered. Default: nothing, for a host that answers the `+` itself.
   */
  readonly newTab?: () => { readonly kind: string; readonly params: Panel['params'] } | undefined
  /**
   * What a body that failed to load does before it says so: the host loads it again as often as it sees fit, or never
   * answers because it is about to reload the page (its build changed under it). Default: the failure shows at once.
   */
  readonly recoverLoad?: (<A>(load: () => Promise<A>) => Effect.Effect<A, unknown>) | undefined
  /**
   * The project the page scopes now (`data-scoped-project`, the bubbles write it): `undefined` while scope is off, `''`
   * for All. A kind that opens on it (`PanelKind.project: 'opens'`, views-and-projects VP21) and is opened naming no
   * `project` takes it in `params.project`. Default: none, so nothing is filled.
   */
  readonly scopedProject?: () => string | undefined
}

type Opened = Extract<LayoutMessage, { readonly _tag: 'OpenedPanel' }>
type Moved = Extract<LayoutMessage, { readonly _tag: 'PointerMoved' }>

/**
 * The layout part (`plans/30-effect-ui.md` §6): `layoutInit`, `layoutUpdate` and `layoutSubscriptions`, the
 * Foldkit `update.ts` and the Commands and Subscriptions of `panels.ts` on Effect UI. The root holds the Model and
 * wraps the Commands (`Command.map`) and the Subscriptions (`wrap`) into its own messages.
 */
export const makeLayoutPart = <R>(options: LayoutPartOptions<R>) => {
  const registry = options.registry
  const defaultDocument = options.defaultDocument ?? (() => documentOf({ layout: emptyLayout }))
  const upgrade = options.upgrade ?? ((layout: Layout) => layout)
  const saveDelay = Duration.millis(options.saveDelay ?? 400)

  const recoverLoad = options.recoverLoad
  const LoadBody = Command.make('LoadBody', { args: { key: Schema.String } }, ({ key }) => {
    const load = () => registry.load(key)
    return Effect.tryPromise(load).pipe(
      Effect.catch(({ cause }) => recoverLoad?.(load) ?? Effect.fail(cause)),
      Effect.map(body =>
        body === undefined ? LayoutMessage.FailedBody({ key, message: `nothing is registered under ${key}` }) : LayoutMessage.LoadedBody({ key }),
      ),
      Effect.catch(error => Effect.succeed(LayoutMessage.FailedBody({ key, message: String(error) }))),
    )
  })

  /** The Model before the saved layout is read: the default arrangement, nothing loaded, not yet restored. */
  const layoutInit = (): LayoutStep => ({
    model: {
      layout: defaultDocument().layout,
      loaded: [],
      failed: {},
      gesture: idleGesture,
      phone: false,
      menu: null,
      menuPoint: null,
      restored: false,
      revision: 0,
      saved: 0,
      notice: '',
      kinds: registry.version(),
      presets: [],
      presetName: '',
      presetForm: null,
      preset: null,
      mainGroup: null,
      recent: [],
      zen: null,
      alerts: [],
      prompts: {},
      closing: null,
      menuText: '',
      dropped: null,
      opens: 0,
      mounts: {},
      maxTabs: 8,
    },
    commands: [LoadLayout.make()],
  })

  const step = (model: LayoutModel, commands: LayoutStep['commands'] = []): LayoutStep => ({ model, commands })

  /** A layout change worth saving: bumps the revision the save subscription debounces on. */
  const commit = (model: LayoutModel, layout: Layout, commands: LayoutStep['commands'] = []): LayoutStep =>
    layout === model.layout
      ? step(model, commands)
      : step(
          {
            ...model,
            layout,
            revision: model.revision + 1,
            mainGroup: layout.active !== null && Layouts.mainGroups(layout).includes(layout.active) ? layout.active : model.mainGroup,
            recent: remember(model.recent, Layouts.activePanel(model.layout)?.id, Layouts.activePanel(layout)?.id, layout),
            zen: stillZen(model, layout),
            alerts: model.alerts.filter(panel => outOfSight(layout, panel)),
            prompts: Record.filter(model.prompts, (_question, panel) => layout.panels[panel] !== undefined),
            mounts: Record.filter(model.mounts, (_mount, panel) => layout.panels[panel] !== undefined),
          },
          commands,
        )

  /**
   * A change that closes panels, unless one of them says closing costs something (`prompts`): then nothing closes yet
   * and the question shows, naming every panel the change closes, which Close closes (VS Code, iTerm).
   */
  const closeAsking = (model: LayoutModel, layout: Layout, commands: LayoutStep['commands'] = []): LayoutStep => {
    const closed = Object.keys(model.layout.panels).filter(panel => layout.panels[panel] === undefined)
    const asked = closed.flatMap(panel => {
      const question = model.prompts[panel]
      return question === undefined ? [] : [question]
    })[0]
    if (asked === undefined) return commit(model, layout, commands)
    return step({ ...model, menu: null, closing: { panels: closed, question: asked } })
  }

  /** Where a panel opened without a target goes: the focused group, or the main area when a dock or nothing has focus. */
  const openTarget = (model: LayoutModel): string | undefined => {
    const active = model.layout.active
    const main = Layouts.mainGroups(model.layout)
    if (active !== null && Layouts.dockOf(model.layout, active) === undefined) return active
    return model.mainGroup !== null && main.includes(model.mainGroup) ? model.mainGroup : main[0]
  }

  /** Zen shows one panel alone: the given group's, else the main area's focused one. Leaving focuses its tab again. */
  const toggleZen = (model: LayoutModel, group?: string): LayoutStep => {
    if (model.zen !== null) return step({ ...model, zen: null }, [FocusSelector.make({ selector: tabSelector(model.zen, model.phone) })])
    const into = group ?? openTarget(model)
    const panel = into === undefined ? undefined : model.layout.groups[into]?.active
    return panel === undefined ? step(model) : step({ ...model, zen: panel, menu: null })
  }

  /**
   * A panel whose body shows something else now, drawn already: its params follow, its body stays. Two panels may come to
   * show the same thing that way: the one that moved is then a copy, so a restore keeps both.
   */
  const movedTo = (model: LayoutModel, panel: Panel, changes: Panel['params']): LayoutStep => {
    const params = Record.filter({ ...panel.params, ...changes }, value => value !== '')
    const mounts = { ...model.mounts, [panel.id]: { ...mountOf(model.mounts, panel), now: params, asked: false } }
    if (sameParams(params, panel.params)) return step({ ...model, mounts })
    const { copy: _copy, ...rest } = panel
    const key = identity({ kind: panel.kind, params })
    const twin = key !== undefined && Object.values(model.layout.panels).some(other => other.id !== panel.id && identity(other) === key)
    const moved: Panel = twin ? { ...rest, params, copy: true } : { ...rest, params }
    return commit({ ...model, mounts }, { ...model.layout, panels: { ...model.layout.panels, [panel.id]: moved } })
  }

  /** Which open panel this one duplicates: its kind when single-instance, else its kind and instance key; a copy none. */
  const identity = (panel: Pick<Panel, 'kind' | 'params' | 'copy'>): string | undefined => {
    if (panel.copy === true) return undefined
    const kind = registry.kind(panel.kind)
    if (kind?.multiple === false) return panel.kind
    const key = Bodies.instanceKeyOf(kind, panel.params)
    return key === undefined ? undefined : `${panel.kind}/${key}`
  }

  /** The kind an alias (an older id a kind still answers to) stands for, so one view is never stored under two ids. */
  const canonicalKind = (kind: string): string => registry.kind(kind)?.id ?? kind

  /** A rail shows one icon per view, also of a kind that allows several: its kind and instance key; a copy none. */
  const railIdentity = (panel: Pick<Panel, 'kind' | 'params' | 'copy'>): string | undefined =>
    panel.copy === true ? undefined : `${canonicalKind(panel.kind)}/${Bodies.instanceKeyOf(registry.kind(panel.kind), panel.params) ?? ''}`

  const railGroups = (layout: Layout): ReadonlyArray<string> =>
    Object.values(Layouts.docksOf(layout)).flatMap(dock => (dock.group === null ? [] : [dock.group]))

  /** The panel of this view the dock on `side` already holds. */
  const onDock = (layout: Layout, side: 'left' | 'right', panel: Pick<Panel, 'kind' | 'params' | 'copy'>): Panel | undefined => {
    const key = railIdentity(panel)
    const group = Layouts.docksOf(layout)[side].group
    if (key === undefined || group === null) return undefined
    return (layout.groups[group]?.panels ?? []).map(id => layout.panels[id]).find(other => other !== undefined && railIdentity(other) === key)
  }

  /**
   * A layout from storage, a preset or an older build can hold a second instance of a single-instance kind or key, or a
   * rail can hold one view twice (once under an alias): aliases read as their kind and later copies close.
   */
  const singleInstances = (stored: Layout): Layout => {
    const aliased = Object.values(stored.panels).filter(panel => canonicalKind(panel.kind) !== panel.kind)
    const layout =
      aliased.length === 0
        ? stored
        : { ...stored, panels: { ...stored.panels, ...Object.fromEntries(aliased.map(panel => [panel.id, { ...panel, kind: canonicalKind(panel.kind) }])) } }
    const seen = new Set<string>()
    const rails = new Set(railGroups(layout))
    return Layouts.panelOrder(layout).reduce((next, panel) => {
      const group = Layouts.groupOf(next, panel.id)?.id
      const id = identity(panel) ?? (group !== undefined && rails.has(group) ? railIdentity(panel) : undefined)
      if (id === undefined) return next
      const scoped = identity(panel) === undefined ? `${group}:${id}` : id
      if (seen.has(scoped)) return Layouts.closePanel(next, { panel: panel.id })
      seen.add(scoped)
      return next
    }, layout)
  }

  const focusActiveTab = (model: LayoutModel, layout: Layout) => {
    const panel = Layouts.activePanel(layout)
    return panel === undefined ? [] : [FocusSelector.make({ selector: tabSelector(panel.id, model.phone) })]
  }

  const keyCommand = (layout: Layout, command: KeyCommand): Layout => {
    switch (command) {
      case 'focusNext':
        return Layouts.focusAdjacent(layout, { step: 1 })
      case 'focusPrevious':
        return Layouts.focusAdjacent(layout, { step: -1 })
      case 'nextTab':
        return Layouts.cycleTab(layout, { step: 1 })
      case 'previousTab':
        return Layouts.cycleTab(layout, { step: -1 })
      case 'splitRight':
      case 'moveRight':
        return Layouts.splitActive(layout, { edge: 'right' })
      case 'splitDown':
      case 'moveDown':
        return Layouts.splitActive(layout, { edge: 'bottom' })
      case 'moveLeft':
        return Layouts.splitActive(layout, { edge: 'left' })
      case 'moveUp':
        return Layouts.splitActive(layout, { edge: 'top' })
      case 'closeTab': {
        const panel = Layouts.activePanel(layout)
        return panel === undefined ? layout : Layouts.closePanel(layout, { panel: panel.id })
      }
      case 'maximize':
        return layout.active === null ? layout : Layouts.toggleMaximize(layout, { group: layout.active })
      case 'float':
        if (layout.active === null) return layout
        return Layouts.isFloating(layout, layout.active)
          ? Layouts.dockGroup(layout, { group: layout.active })
          : Layouts.floatGroup(layout, { group: layout.active })
      case 'toggleLeft':
        return Layouts.toggleDock(layout, { side: 'left' })
      case 'toggleRight':
        return Layouts.toggleDock(layout, { side: 'right' })
      case 'toggleBottom':
        return Layouts.toggleBottom(layout, {})
      case 'zen':
        return layout
    }
  }

  /** Moves a group's shown tab into a dock or out of one into the split tree (the menu's keyboard way to do a drag). */
  const moveShown = (layout: Layout, group: string, action: 'toLeft' | 'toRight' | 'toBottom' | 'toMain'): Layout => {
    const panel = layout.groups[group]?.active
    if (panel === undefined) return layout
    if (action === 'toMain') return Layouts.movePanel(layout, { panel, to: { _tag: 'Root', edge: 'right' } })
    if (action === 'toBottom') {
      const bottom = Layouts.bottomOf(layout).group
      return Layouts.movePanel(layout, { panel, to: { _tag: 'Bottom', index: bottom === null ? 0 : (layout.groups[bottom]?.panels.length ?? 0) } })
    }
    const side = action === 'toLeft' ? 'left' : 'right'
    const dockGroup = Layouts.docksOf(layout)[side].group
    const index = dockGroup === null ? 0 : (layout.groups[dockGroup]?.panels.length ?? 0)
    return Layouts.movePanel(layout, { panel, to: { _tag: 'Dock', side, index } })
  }

  const fallbackTarget = (into: string | undefined): DropTarget => (into === undefined ? { _tag: 'Root', edge: 'right' } : { _tag: 'Center', group: into })

  /** A group menu's action: closing, moving the shown tab, docking, or the key command of the same name on that group. */
  const groupAction = (layout: Layout, group: string, action: Exclude<GroupAction, 'zen' | 'openCopy'>): Layout => {
    if (action === 'close') return Layouts.closeGroup(layout, { group })
    if (action === 'toLeft' || action === 'toRight' || action === 'toBottom' || action === 'toMain') return moveShown(layout, group, action)
    if (action === 'dock') return Layouts.dockGroup(layout, { group })
    return keyCommand(Layouts.focusGroup(layout, { group }), action)
  }

  /**
   * Beyond `web.maxTabs`, the main area's oldest tab closes: a preview tab first, then an unpinned kept tab, then a
   * pinned one (least recent use first). Never the tab just opened, never one that asks before it closes.
   */
  const evict = (model: LayoutModel, layout: Layout, opened: string): Layout => {
    const leastRecent = (candidates: ReadonlyArray<string>): string | undefined => {
      const at = (id: string) => {
        const index = model.recent.indexOf(id)
        return index === -1 ? Number.MAX_SAFE_INTEGER : index
      }
      return [...candidates].sort((a, b) => at(b) - at(a))[0]
    }
    let next = layout
    for (;;) {
      const main = new Set(Layouts.mainGroups(next).flatMap(group => next.groups[group]?.panels ?? []))
      const ids = Layouts.panelOrder(next)
        .map(panel => panel.id)
        .filter(id => next.panels[id] !== undefined && main.has(id))
      if (ids.length <= model.maxTabs) return next
      const candidates = ids.filter(id => id !== opened && model.prompts[id] === undefined)
      const previews = candidates.filter(id => next.panels[id]?.preview === true)
      const unpinned = candidates.filter(id => next.panels[id]?.preview !== true && next.panels[id]?.pinned !== true)
      const pinned = candidates.filter(id => next.panels[id]?.pinned === true)
      const victim = leastRecent(previews) ?? leastRecent(unpinned) ?? leastRecent(pinned)
      if (victim === undefined) return next
      next = Layouts.closePanel(next, { panel: victim })
    }
  }

  /**
   * Views-and-projects VP21: a kind that opens on the page's project (`PanelKind.project: 'opens'`) takes the project the
   * bubbles chose in `params.project` when the opener names none, as a thread view takes the focused thread (the new-thread
   * page is one: VP24). All (`''`)
   * and scope off fill nothing, so the view opens on every project as it did before; a move (a drop, a place picked for
   * an open panel) takes the panel as it is. Declared as data: no kind is named here.
   */
  const onScopedProject = (asked: Opened): Opened => {
    const project = options.scopedProject?.()
    if (project === undefined || project === '' || asked.move === true || 'project' in asked.params) return asked
    const kind = registry.kind(asked.kind)
    if (kind?.project !== 'opens') return asked
    // An instance that names its item (`instanceKey` filled: a thread) is that item's own view and keeps its project; only
    // an open that names none (the new-thread page) takes the scoped one.
    const named = kind.instanceKey === undefined ? undefined : asked.params[kind.instanceKey]
    return typeof named === 'string' && named !== '' ? asked : { ...asked, params: { ...asked.params, project } }
  }

  /**
   * Opening a kind that is single-instance, or an instance whose key is already open, focuses the open panel; a kind that
   * `retargets` also gives it the opener's params. A `preview` open lands in the focused group's preview tab (VS Code):
   * an existing preview tab of the kind takes the instance, a `replace` target of the kind becomes the preview tab, else
   * a new preview tab opens. A phone has one tab visible, so it keeps its replace behaviour and opens no preview.
   */
  const open = (opened: LayoutModel, asked: Opened): LayoutStep => {
    const next = placeOpened(opened, asked)
    const before = opened.layout.panels
    // The panel this open made, or gave other params: its body mounts on them, whatever it showed or the address bar says.
    const given = Object.values(next.model.layout.panels).filter(panel => {
      const was = before[panel.id]
      return was === undefined || !sameParams(was.params, panel.params)
    })
    return given.length === 0 ? next : { ...next, model: remounted(next.model, given) }
  }

  /** The bodies of `panels` mount again on the params they hold now, as an opener's. */
  const remounted = (model: LayoutModel, panels: ReadonlyArray<Panel>): LayoutModel => {
    const mounts = Object.fromEntries(
      panels.map(panel => [panel.id, { params: panel.params, now: panel.params, asked: true, turn: (model.mounts[panel.id]?.turn ?? 0) + 1 }]),
    )
    return { ...model, mounts: { ...model.mounts, ...mounts } }
  }

  /** The rail's icon means the whole view: a panel an opener narrowed to one thing (`PanelKind.narrowedBy`) drops that. */
  const widened = (model: LayoutModel, id: string): LayoutModel => {
    const panel = model.layout.panels[id]
    const narrowing = panel === undefined ? [] : (registry.kind(panel.kind)?.narrowedBy ?? [])
    if (panel === undefined || !narrowing.some(param => panel.params[param] !== undefined && panel.params[param] !== '')) return model
    const whole = { ...panel, params: Record.filter(panel.params, (_, param) => !narrowing.includes(param)) }
    return remounted({ ...model, layout: { ...model.layout, panels: { ...model.layout.panels, [id]: whole } } }, [whole])
  }

  const placeOpened = (opened: LayoutModel, asked: Opened): LayoutStep => {
    // Chosen from a group's menu: the menu closes like after any of its actions.
    const model = { ...opened, menu: null, opens: opened.opens + 1 }
    const message = onScopedProject(canonicalKind(asked.kind) === asked.kind ? asked : { ...asked, kind: canonicalKind(asked.kind) })
    const key = identity(message)
    const docked = message.to?._tag === 'Dock' ? onDock(model.layout, message.to.side, message) : undefined
    // A keyless view can still be reopened by id. Keep its dock and focus its search on every open.
    const named = message.panel === undefined ? undefined : model.layout.panels[message.panel]
    const reuse = named?.kind === message.kind && identity(named) === undefined && registry.kind(message.kind)?.instanceKey !== undefined
    // The panel the opener names by id, when it shows this very instance, before another showing the same.
    const same = named?.kind === message.kind && key !== undefined && identity({ kind: named.kind, params: named.params }) === key ? named : undefined
    const existing = same ?? (key === undefined ? (reuse ? named : docked) : Object.values(model.layout.panels).find(panel => identity(panel) === key))
    const moved =
      existing === undefined || message.to === undefined || message.move !== true
        ? model.layout
        : Layouts.movePanel(model.layout, { panel: existing.id, to: message.to })
    if (existing !== undefined) {
      // An open naming params goes there, as a Linear link navigates the open view: the palette's Backlog row opens the
      // one board on its item; one with none only shows the panel. A kind that `retargets` merges them over its own and
      // counts the reopen, so even an open naming nothing new mounts it again (a preview's Reload). A background open
      // keeps the current tab and focus where they are (Cmd/Ctrl-click on a link to what is already open).
      if (message.background === true) return commit(model, model.layout)
      const kept = message.preview !== true && existing.preview === true ? Layouts.keepPanel(moved, { panel: existing.id }) : moved
      const merges = registry.kind(existing.kind)?.retargets === true
      const reopened = Number(existing.params['reopened'] ?? 0) + 1
      const params = merges ? { ...existing.params, ...message.params, reopened } : message.params
      const retarget = merges || (Object.keys(params).length > 0 && !sameParams(existing.params, params))
      const shown = retarget ? Layouts.retargetPanel(kept, { panel: existing.id, params }) : kept
      // A phone draws no tab to focus. An explicit reopen can still focus the search in the visible body.
      return commit(model, Layouts.activatePanel(shown, { panel: existing.id }), [focusOpened(existing.id, model.phone, reuse)])
    }
    const into = openTarget(model)
    const aside = message.beside === true && !model.phone && into !== undefined ? into : undefined
    const destination = message.to ?? (aside === undefined ? undefined : { _tag: 'Edge' as const, group: aside, edge: 'right' as const })
    const group = into === undefined ? undefined : model.layout.groups[into]
    const focused = group === undefined ? undefined : model.layout.panels[group.active]
    const target = message.panel === undefined ? (message.replace === true ? focused : undefined) : named
    if (message.preview === true && !model.phone) {
      const previewTab = group?.panels.map(id => model.layout.panels[id]).find(panel => panel?.preview === true && panel.pinned !== true)
      if (previewTab?.kind === message.kind)
        return commit(
          model,
          Layouts.activatePanel(
            Layouts.retargetPanel(
              model.layout,
              message.title === undefined
                ? { panel: previewTab.id, params: message.params }
                : { panel: previewTab.id, params: message.params, title: message.title },
            ),
            { panel: previewTab.id },
          ),
        )
      if (message.replace === true && target?.kind === message.kind && target.pinned !== true)
        return commit(
          model,
          Layouts.activatePanel(
            Layouts.retargetPanel(
              model.layout,
              message.title === undefined
                ? { panel: target.id, params: message.params, preview: true }
                : { panel: target.id, params: message.params, title: message.title, preview: true },
            ),
            { panel: target.id },
          ),
        )
      const previewId = Layouts.nextPanelId(model.layout)
      const previewPlaced = { kind: message.kind, params: message.params, to: destination ?? fallbackTarget(into), preview: true }
      const previewLayout = Layouts.openPanel(model.layout, message.title === undefined ? previewPlaced : { ...previewPlaced, title: message.title })
      return commit(model, evict(model, previewLayout, previewId), [focusOpened(previewId, model.phone)])
    }
    // A pinned tab is never retargeted (a browser's pinned tab, VS Code's pinned editor): another thread opens in a
    // tab of its own instead, leaving the pinned one on what it showed.
    if (target?.kind === message.kind && target.pinned !== true)
      return commit(
        model,
        // The retargeted panel is shown, also when another area had the focus (a phone showing Usage).
        Layouts.activatePanel(
          Layouts.retargetPanel(
            model.layout,
            message.title === undefined ? { panel: target.id, params: message.params } : { panel: target.id, params: message.params, title: message.title },
          ),
          { panel: target.id },
        ),
      )
    const id = Layouts.nextPanelId(model.layout)
    const placed = { kind: message.kind, params: message.params, to: destination ?? fallbackTarget(into) }
    const layout = Layouts.openPanel(
      model.layout,
      message.background === true
        ? { ...placed, ...(message.title === undefined ? {} : { title: message.title }), background: true }
        : message.title === undefined
          ? placed
          : { ...placed, title: message.title },
    )
    return commit(model, evict(model, layout, id), message.background === true ? [] : [focusOpened(id, model.phone)])
  }

  /**
   * A tab dropped at `to`: moved there, or with `copy` a second instance of its kind opened there while it stays (VS Code's
   * split of one editor into two groups, each with its own view state). A kind keyed by what it shows (a thread) keeps one
   * tab per thing, and a single-instance kind the host draws from one shared state cannot hold two: their copy is the
   * open tab, shown.
   */
  const placed = (model: LayoutModel, options: { readonly panel: string; readonly to: DropTarget; readonly copy: boolean }): LayoutStep => {
    const panel = model.layout.panels[options.panel]
    if (!options.copy || panel === undefined) return commit(model, Layouts.movePanel(model.layout, { panel: options.panel, to: options.to }))
    if (!Bodies.copiable(registry.kind(panel.kind), panel.params))
      return commit(model, Layouts.activatePanel(model.layout, { panel: panel.id }), [FocusSelector.make({ selector: tabSelector(panel.id, model.phone) })])
    const id = Layouts.nextPanelId(model.layout)
    return commit(model, Layouts.openPanel(model.layout, { kind: panel.kind, params: panel.params, to: options.to, copy: true }), [
      FocusSelector.make({ selector: tabSelector(id, model.phone) }),
    ])
  }

  /**
   * This tab's view again in the main area, the tab staying where it is (a rail item's ⌘-click, a sidebar's Open in a
   * new tab): beside the original in its strip there, else where the layout opens a panel. A kind that cannot hold two
   * instances is only shown (`placed`).
   */
  const copiedTab = (model: LayoutModel, panel: string): LayoutStep => {
    const group = Layouts.groupOf(model.layout, panel)
    if (group === undefined) return step(model)
    const to: DropTarget =
      Layouts.dockOf(model.layout, group.id) === undefined
        ? { _tag: 'Tab', group: group.id, index: group.panels.indexOf(panel) + 1 }
        : fallbackTarget(openTarget(model))
    return placed(model, { panel, to, copy: true })
  }

  /**
   * Open another in a tab: the group's shown tab again (VS Code's split of one editor, a browser's Duplicate tab), beside
   * the original in its strip; a sidebar's goes to the main area, where a new tab opens.
   */
  const openCopy = (model: LayoutModel, group: string): LayoutStep => {
    const panel = model.layout.groups[group]?.active
    return panel === undefined ? step(model) : copiedTab(model, panel)
  }

  const pointerMoved = (model: LayoutModel, message: Moved): LayoutStep => {
    const gesture = stepGesture(model.gesture, { type: 'move', x: message.x, y: message.y, target: message.target, copy: message.copy === true })
    const context = gesture.context
    const side = dockOfPath(context.path)
    if (gesture.value === 'resizing' && side !== undefined) {
      const start = context.startSizes[0] ?? 0
      const along = message.x - context.startX
      const wanted = side === 'left' ? start + along : start - along
      // A drag stops at half the room between the two sidebars; a list already wider (the window shrank) may only narrow.
      const reach = message.dockReach !== undefined && message.dockReach > 0 ? Math.max(message.dockReach, Math.min(start, wanted)) : wanted
      return step({ ...model, gesture, layout: Layouts.resizeDock(model.layout, { side, width: Math.min(wanted, reach) }) })
    }
    if (gesture.value === 'resizing' && isBottomPath(context.path))
      return step({ ...model, gesture, layout: Layouts.resizeBottom(model.layout, { height: (context.startSizes[0] ?? 0) - (message.y - context.startY) }) })
    const stacked = dockStackOfPath(context.path)
    if (gesture.value === 'resizing' && stacked !== undefined && message.extent > 0) {
      const split = (context.startSizes[0] ?? 0.5) + (message.y - context.startY) / message.extent
      return step({ ...model, gesture, layout: Layouts.resizeDockStack(model.layout, { side: stacked, split }) })
    }
    if (gesture.value === 'resizing' && message.extent > 0) {
      const start = { before: context.startSizes[context.index] ?? 0, after: context.startSizes[context.index + 1] ?? 0 }
      const along = branchAt(model.layout.root, context.path)?.orientation === 'column' ? message.y - context.startY : message.x - context.startX
      const pair = start.before + start.after
      const before = Math.min(Math.max(start.before + along / message.extent, minimumFraction), pair - minimumFraction)
      const sizes = context.startSizes.map((size, index) => (index === context.index ? before : index === context.index + 1 ? pair - before : size))
      return step({ ...model, gesture, layout: Layouts.setSizes(model.layout, { path: context.path, sizes }) })
    }
    if (gesture.value === 'movingFloat' && context.startRect !== null && context.group !== null && message.width > 0 && message.height > 0) {
      const rect = Layouts.clampRect({
        ...context.startRect,
        x: context.startRect.x + (message.x - context.startX) / message.width,
        y: context.startRect.y + (message.y - context.startY) / message.height,
      })
      return step({ ...model, gesture, layout: Layouts.moveFloating(model.layout, { group: context.group, rect }) })
    }
    // A folder's popover stays open while one of its views is pressed (a click shows it) or dragged inside it (a reorder,
    // iOS's open folder); dragged out of it, the popover makes way so the rail takes the drop.
    const target = gesture.context.target
    const insideOpen = target?._tag === 'Folder' && target.index !== undefined && model.menu === `${folderMenu}${target.onto}`
    const menu = gesture.value === 'dragging' && model.menu?.startsWith(folderMenu) === true && !insideOpen ? null : model.menu
    return step(gesture === model.gesture && menu === model.menu ? model : { ...model, gesture, menu })
  }

  const released = (model: LayoutModel): LayoutStep => {
    const gesture = model.gesture
    const next = { ...model, gesture: stepGesture(gesture, { type: 'release' }) }
    const drop = droppedSource(model, LayoutMessage.PointerReleased())
    if (drop !== undefined) return open(next, openingAt(drop))
    if (gesture.value === 'dragging' && gesture.context.panel !== null && gesture.context.target !== null)
      return placed({ ...next, dropped: gesture.context.panel }, { panel: gesture.context.panel, to: gesture.context.target, copy: gesture.context.copy })
    if (gesture.value === 'resizing' || gesture.value === 'movingFloat') return step({ ...next, revision: model.revision + 1 })
    return step(next)
  }

  const cancelled = (model: LayoutModel): LayoutStep => {
    const context = model.gesture.context
    const gesture = stepGesture(model.gesture, { type: 'cancel' })
    const side = dockOfPath(context.path)
    if (model.gesture.value === 'resizing' && side !== undefined)
      return step({ ...model, gesture, layout: Layouts.resizeDock(model.layout, { side, width: context.startSizes[0] ?? 0 }) })
    if (model.gesture.value === 'resizing' && isBottomPath(context.path))
      return step({ ...model, gesture, layout: Layouts.resizeBottom(model.layout, { height: context.startSizes[0] ?? 0 }) })
    const stacked = dockStackOfPath(context.path)
    if (model.gesture.value === 'resizing' && stacked !== undefined)
      return step({ ...model, gesture, layout: Layouts.resizeDockStack(model.layout, { side: stacked, split: context.startSizes[0] ?? 0.5 }) })
    if (model.gesture.value === 'resizing')
      return step({ ...model, gesture, layout: Layouts.setSizes(model.layout, { path: context.path, sizes: context.startSizes }) })
    if (model.gesture.value === 'movingFloat' && context.group !== null && context.startRect !== null)
      return step({ ...model, gesture, layout: Layouts.moveFloating(model.layout, { group: context.group, rect: context.startRect }) })
    return step({ ...model, gesture })
  }

  const applied = (model: LayoutModel, document: { readonly layout: Layout }): LayoutModel => ({
    ...model,
    layout: singleInstances(upgrade(document.layout)),
    menu: null,
    zen: null,
    revision: model.revision + 1,
  })

  /** The menus close and the layout now shows `preset` (or none), kept with the device's layout by the next save. */
  const named = (model: LayoutModel, preset: string | null): LayoutModel => ({
    ...model,
    menu: null,
    presetName: '',
    presetForm: null,
    preset,
    revision: model.revision + 1,
  })

  const layoutUpdate = (model: LayoutModel, message: LayoutMessage): LayoutStep =>
    Match.valueTags(message, {
      Restored: message => {
        // A change made before the saved layout arrived wins: it is newer than what was stored.
        if (model.revision > 0) return step({ ...model, restored: true, notice: message.notice })
        const layout = singleInstances(upgrade((message.document ?? defaultDocument()).layout))
        // Zen entered before the saved layout arrived (it bumps no revision) stays while its panel is still there.
        const zen = model.zen !== null && layout.panels[model.zen] !== undefined ? model.zen : null
        return step({ ...model, layout, restored: true, notice: message.notice, zen, preset: message.document?.preset ?? null })
      },
      SaveDue: message =>
        message.revision === model.revision && model.restored
          ? step(model, [SaveLayout.make({ revision: message.revision, document: deviceDocumentOf(model) })])
          : step(model),
      Saved: message =>
        step({
          ...model,
          saved: Math.max(model.saved, message.revision),
          notice: model.notice.startsWith('The layout was not saved') ? '' : model.notice,
        }),
      SaveFailed: message => step({ ...model, notice: message.message }),
      OpenedPanel: message => open(model, message),
      // A phone draws no drop targets, and zen hides every other place a drop could go.
      PressedSource: message =>
        model.phone || model.zen !== null
          ? step(model)
          : step({ ...model, gesture: stepGesture(model.gesture, { type: 'pressSource', source: message.source, x: message.x, y: message.y }), menu: null }),
      PressedTab: message => {
        if (message.button !== 0) return step(model)
        // A rail item is shown by its click (`ClickedRail`), which also collapses the dock it already shows.
        const group = Layouts.groupOf(model.layout, message.panel)
        const inDock = group !== undefined && Layouts.dockOf(model.layout, group.id) !== undefined
        const activated = inDock ? model : commit(model, Layouts.activatePanel(model.layout, { panel: message.panel })).model
        const menu = model.menu?.startsWith(folderMenu) === true ? model.menu : null
        return step({
          ...activated,
          gesture: stepGesture(model.gesture, { type: 'pressTab', panel: message.panel, x: message.x, y: message.y }),
          menu,
          dropped: null,
        })
      },
      ActivatedTab: message =>
        commit({ ...model, menu: null }, Layouts.activatePanel(model.layout, { panel: message.panel }), [
          FocusSelector.make({ selector: tabSelector(message.panel, model.phone) }),
        ]),
      ShowedTab: message => commit({ ...model, menu: null }, Layouts.activatePanel(model.layout, { panel: message.panel })),
      ClosedTab: message => {
        const closed = Layouts.closePanel(model.layout, { panel: message.panel })
        // On a phone, closing the shown panel goes back to the one shown before it, not to its group neighbour.
        const back =
          model.phone && Layouts.activePanel(model.layout)?.id === message.panel
            ? model.recent.find(id => id !== message.panel && closed.panels[id] !== undefined)
            : undefined
        const layout = back === undefined ? closed : Layouts.activatePanel(closed, { panel: back })
        return closeAsking({ ...model, menu: null }, layout, focusActiveTab(model, layout))
      },
      ClosedTabs: message => closeAsking({ ...model, menu: null }, Layouts.closeTabs(model.layout, message)),
      ConfirmedClose: () => {
        if (model.closing === null) return step(model)
        const layout = model.closing.panels.reduce((each, panel) => Layouts.closePanel(each, { panel }), model.layout)
        return commit({ ...model, closing: null }, layout, focusActiveTab(model, layout))
      },
      CancelledClose: () =>
        model.closing === null ? step(model) : step({ ...model, closing: null }, model.layout.active === null ? [] : focusActiveTab(model, model.layout)),
      PinnedTab: message =>
        commit({ ...model, menu: null }, Layouts.pinPanel(model.layout, { panel: message.panel, pinned: message.pinned }), [
          FocusSelector.make({ selector: tabSelector(message.panel, model.phone) }),
        ]),
      KeptTab: message => commit(model, Layouts.keepPanel(model.layout, { panel: message.panel })),
      SetMaxTabs: message => step({ ...model, maxTabs: message.max }),
      RequestedNewTab: message => {
        // A sidebar's new tab is its rail's compact list (Arc's, VS Code's activity bar), never a launcher squeezed into the list.
        const side = Layouts.dockOf(model.layout, message.group)
        if (side !== undefined) return step({ ...model, menu: `add:${side}`, presetName: '', menuText: '' })
        const newTab = options.newTab?.()
        if (newTab === undefined || model.layout.groups[message.group] === undefined) return step(model)
        return open(model, LayoutMessage.OpenedPanel({ kind: newTab.kind, params: newTab.params, to: { _tag: 'Center', group: message.group } }))
      },
      ClickedRail: message => {
        if (model.dropped === message.panel) return step({ ...model, dropped: null })
        const group = Layouts.groupOf(model.layout, message.panel)
        const side = group === undefined ? undefined : Layouts.dockOf(model.layout, group.id)
        if (group === undefined || side === undefined) return step(model)
        const shown = group.active === message.panel && !Layouts.docksOf(model.layout)[side].collapsed
        if (shown) return commit({ ...model, menu: null }, Layouts.toggleDock(model.layout, { side, collapsed: true }))
        const whole = widened(model, message.panel)
        // From `model`: the commit compares layouts to keep the change.
        return commit({ ...whole, layout: model.layout, menu: null }, Layouts.activatePanel(whole.layout, { panel: message.panel }))
      },
      CopiedTab: message => copiedTab({ ...model, menu: null }, message.panel),
      EditedRail: message => {
        const layout = Rails.apply(model.layout, message.edit)
        // A new folder opens at once with its name field focused, as Finder and iOS name a new folder.
        const created = message.edit._tag === 'CreateFolder' && layout !== model.layout ? `f${model.layout.seq}` : undefined
        if (created !== undefined)
          return commit({ ...model, menu: `${folderMenu}${created}`, menuText: '' }, layout, [FocusSelector.make({ selector: `#wb-folder-name-${created}` })])
        // A folder's popover closes with its folder (deleted, or dissolved by the edit).
        const folder = model.menu?.startsWith(folderMenu) === true ? model.menu.slice(folderMenu.length) : undefined
        const gone = folder !== undefined && folderName(layout, folder) === undefined
        return commit(gone ? { ...model, menu: null } : model, layout)
      },
      RenamingFolder: message => {
        const name = folderName(model.layout, message.folder)
        if (name === undefined) return step(model)
        return step({ ...model, menu: `${folderMenu}${message.folder}`, menuText: name }, [
          FocusSelector.make({ selector: `#wb-folder-name-${message.folder}` }),
        ])
      },
      TypedMenuText: message => step({ ...model, menuText: message.value }),
      RequestedRailOrganize: () => step({ ...model, menu: null }),
      SetProjectScope: ({ on }) => {
        if ((model.layout.projectScope === true) === on) return step(model)
        const { projectScope: _off, ...rest } = model.layout
        return commit(model, on ? { ...model.layout, projectScope: true } : rest)
      },
      SetProjects: ({ projects }) => {
        const { projects: shown, ...rest } = model.layout
        if (projects === null) return shown === undefined ? step(model) : commit(model, rest)
        // Each path once, in the order given: a list that names a project twice would draw two bubbles for it.
        const next = [...new Set(projects)]
        if (shown !== undefined && shown.length === next.length && shown.every((path, index) => path === next[index])) return step(model)
        return commit(model, { ...model.layout, projects: next })
      },
      SetApps: ({ apps }) => {
        const { apps: ordered, ...rest } = model.layout
        if (apps === null) return ordered === undefined ? step(model) : commit(model, rest)
        // Each kind once, in the order given: a list that names an app twice would draw it twice.
        const next = [...new Set(apps)]
        if (ordered !== undefined && ordered.length === next.length && ordered.every((kind, index) => kind === next[index])) return step(model)
        return commit(model, { ...model.layout, apps: next })
      },
      ToggledDock: message =>
        commit(
          { ...model, menu: null },
          Layouts.toggleDock(model.layout, {
            side: message.side,
            ...(message.collapsed === undefined ? {} : { collapsed: message.collapsed }),
          }),
        ),
      PressedDockSplitter: message =>
        step({
          ...model,
          gesture: stepGesture(model.gesture, {
            type: 'pressSplitter',
            path: dockPath[message.side],
            index: 0,
            x: message.x,
            y: message.y,
            sizes: [Layouts.docksOf(model.layout)[message.side].width],
          }),
        }),
      NudgedDock: message =>
        commit(model, Layouts.resizeDock(model.layout, { side: message.side, width: Layouts.docksOf(model.layout)[message.side].width + message.delta })),
      PressedDockStackSplitter: message =>
        step({
          ...model,
          gesture: stepGesture(model.gesture, {
            type: 'pressSplitter',
            path: dockStackPath[message.side],
            index: 0,
            x: message.x,
            y: message.y,
            sizes: [Layouts.docksOf(model.layout)[message.side].stack?.split ?? 0.5],
          }),
        }),
      ToggledBottom: () => commit({ ...model, menu: null }, Layouts.toggleBottom(model.layout, {})),
      MaximizedBottom: () => commit({ ...model, menu: null }, Layouts.maximizeBottom(model.layout, {})),
      PressedBottomSplitter: message =>
        step({
          ...model,
          gesture: stepGesture(model.gesture, {
            type: 'pressSplitter',
            path: bottomPath,
            index: 0,
            x: message.x,
            y: message.y,
            sizes: [Layouts.bottomOf(model.layout).height],
          }),
        }),
      ResizedBottom: message => commit(model, Layouts.resizeBottom(model.layout, { height: message.height })),
      MovedPanel: message => placed(model, { panel: message.panel, to: message.to, copy: message.copy === true }),
      ResizedDockStack: message => commit(model, Layouts.resizeDockStack(model.layout, { side: message.side, split: message.split })),
      FocusedGroup: message =>
        model.layout.active === message.group ? step(model) : commit(model, Layouts.focusGroup(model.layout, { group: message.group })),
      // A tab opened since the press (by its own click) keeps the focus.
      PressedGroup: message =>
        model.layout.active === message.group || (message.opens !== -1 && model.opens !== message.opens)
          ? step(model)
          : commit(model, Layouts.focusGroup(model.layout, { group: message.group })),
      PressedSplitter: message => {
        const sizes = branchSizes(model.layout, message.path)
        return step({
          ...model,
          gesture: stepGesture(model.gesture, { type: 'pressSplitter', path: message.path, index: message.index, x: message.x, y: message.y, sizes }),
        })
      },
      NudgedSplitter: message => commit(model, Layouts.resize(model.layout, { path: message.path, index: message.index, delta: message.delta })),
      EqualizedSplitter: message =>
        commit(model, Layouts.setSizes(model.layout, { path: message.path, sizes: branchSizes(model.layout, message.path).map(() => 1) })),
      PressedFloating: message => {
        const entry = model.layout.floating.find(floating => floating.group === message.group)
        if (entry === undefined) return step(model)
        const focused = Layouts.focusGroup(model.layout, { group: message.group })
        return step({
          ...model,
          layout: focused,
          gesture: stepGesture(model.gesture, { type: 'pressFloat', group: message.group, rect: entry.rect, x: message.x, y: message.y }),
        })
      },
      PointerMoved: message => pointerMoved(model, message),
      ChangedDragCopy: message => {
        const gesture = stepGesture(model.gesture, { type: 'copy', copy: message.copy })
        return gesture === model.gesture ? step(model) : step({ ...model, gesture })
      },
      PointerReleased: () => released(model),
      GestureCancelled: () => cancelled(model),
      Pressed: message => {
        if (message.command === 'zen') return toggleZen({ ...model, menu: null })
        // A layout command waits until zen is left, so leaving restores the same layout.
        if (model.zen !== null) return step(model)
        const layout = keyCommand(model.layout, message.command)
        return closeAsking({ ...model, menu: null }, layout, layout === model.layout ? [] : focusActiveTab(model, layout))
      },
      ChoseGroupAction: message => {
        const action = message.action
        if (action === 'zen') return toggleZen({ ...model, menu: null }, message.group)
        if (action === 'openCopy') return openCopy({ ...model, menu: null }, message.group)
        const layout = groupAction(model.layout, message.group, action)
        return closeAsking({ ...model, menu: null }, layout, focusActiveTab(model, layout))
      },
      ToggledMenu: message => {
        const next = model.menu === message.menu ? null : message.menu
        const at = message.at
        // A right click opens the menu at the pointer; the context-menu key reports no pointer (0, 0): on its control.
        const menuPoint = next === null || at === undefined || (at.x === 0 && at.y === 0) ? null : { menu: next, x: at.x, y: at.y }
        const opened = { ...model, menu: next, menuPoint, presetName: '' }
        // The group menu and the status bar's layout chip both list the saved layouts, read as they open.
        if (next?.startsWith('menu:') === true || next === layoutsMenu) return step({ ...opened, presetForm: null, menuText: '' }, [LoadPresets.make()])
        // A folder's popover opens with its name in its field; the rail `+` with an empty search.
        if (next?.startsWith(folderMenu) === true || next?.startsWith('add:') === true) {
          const menuText = next.startsWith(folderMenu) ? (folderName(model.layout, next.slice(folderMenu.length)) ?? '') : ''
          return step({ ...opened, menuText })
        }
        return step(opened)
      },
      LoadedPresets: message => step({ ...model, presets: message.presets }),
      TypedPresetName: message => step({ ...model, presetName: message.value }),
      SavedPreset: () => {
        const name = model.presetName.trim()
        if (name === '') return step(model)
        return layoutUpdate(
          { ...model, presetForm: null },
          model.presetForm === 'rename' ? LayoutMessage.RenamedPreset({ name }) : LayoutMessage.SavedPresetAs({ name }),
        )
      },
      SavedPresetAs: message => {
        const name = message.name.trim()
        if (name === '') return step(model)
        return step(named(model, name), [SavePreset.make({ name, document: documentOf(model) })])
      },
      RenamingPreset: () =>
        model.preset === null
          ? step(model)
          : step({ ...model, presetForm: 'rename', presetName: model.preset }, [FocusSelector.make({ selector: presetNameField })]),
      NamingPreset: () => step({ ...model, presetForm: 'new', presetName: '' }, [FocusSelector.make({ selector: presetNameField })]),
      CancelledPresetForm: () => step({ ...model, presetForm: null, presetName: '' }),
      RenamedPreset: message => {
        const name = message.name.trim()
        if (model.preset === null || name === '' || name === model.preset) return step({ ...model, menu: null, presetForm: null })
        return step(named(model, name), [RenamePreset.make({ from: model.preset, to: name })])
      },
      DeletedPreset: () => (model.preset === null ? step(model) : step(named(model, null), [RemovePreset.make({ name: model.preset })])),
      RevertedPreset: () => (model.preset === null ? step(model) : step({ ...model, menu: null }, [ApplyPreset.make({ name: model.preset })])),
      ChosePreset: message => {
        const target = message.index === undefined ? { name: message.name } : { name: message.name, index: message.index }
        const leave = model.preset === null ? {} : { leave: { name: model.preset, document: documentOf(model) } }
        return step({ ...model, menu: null }, [ApplyPreset.make({ ...target, ...leave })])
      },
      PresetDone: message => step({ ...model, notice: message.notice }),
      MovedFloating: message => commit(model, Layouts.moveFloating(model.layout, { group: message.group, rect: message.rect })),
      ChangedViewport: message => {
        const mode = model.phone === message.phone ? model : { ...model, phone: message.phone, menu: null, gesture: idleGesture }
        // A narrower window moves a strip's edge without a new layout: the shown tab goes back into view, and the
        // keyboard stays where it is (a resize is not a tab switch).
        const shown = Layouts.activePanel(mode.layout)
        return step(mode, shown === undefined ? [] : [RevealSelector.make({ selector: tabSelector(shown.id, mode.phone) })])
      },
      // A plugin reload registers its bodies again: a drawn one stays drawn while its next body loads
      // (make-before-break); an unregistered one is forgotten, so its placeholder asks for the code again. The
      // layout's own chunks (`docklayout:…`, the rail popovers, the close prompt) are no plugin's and stay loaded: a
      // placeholder that already fetched one is never asked again (the phone's More sheet stayed on its spinner).
      ChangedKinds: message => {
        const loaded = model.loaded.filter(key => key.startsWith('docklayout:') || registry.loaded(key) !== undefined)
        // A kind registered after the restore can make an alias or a rail's second icon known only now.
        const layout = model.restored ? singleInstances(model.layout) : model.layout
        const revision = layout === model.layout ? model.revision : model.revision + 1
        return step(
          { ...model, kinds: message.version, loaded, layout, revision },
          loaded.filter(key => registry.stale(key)).map(key => LoadBody.make({ key })),
        )
      },
      ShownBody: message =>
        model.loaded.includes(message.key) || registry.loaded(message.key) !== undefined
          ? step(model.loaded.includes(message.key) ? model : { ...model, loaded: [...model.loaded, message.key] })
          : step(model, [LoadBody.make({ key: message.key })]),
      LoadedBody: message => {
        const { [message.key]: _cleared, ...failed } = model.failed
        return step({ ...model, loaded: model.loaded.includes(message.key) ? model.loaded : [...model.loaded, message.key], failed })
      },
      FailedBody: message => step({ ...model, failed: { ...model.failed, [message.key]: message.message } }),
      RetriedBodies: () =>
        step(
          { ...model, failed: {} },
          Object.keys(model.failed).map(key => LoadBody.make({ key })),
        ),
      BodyEmitted: message => {
        const prompt = Bodies.closePromptOf(message.event)
        if (prompt !== undefined) {
          if (model.layout.panels[message.instance] === undefined) return step(model)
          const prompts = Record.remove(model.prompts, message.instance)
          return step({ ...model, prompts: prompt.question === null ? prompts : { ...prompts, [message.instance]: prompt.question } })
        }
        // A failure in a view out of sight marks it until it is shown; one in plain sight needs no mark.
        if (Bodies.alertOf(message.event) !== undefined)
          return outOfSight(model.layout, message.instance) && !model.alerts.includes(message.instance)
            ? step({ ...model, alerts: [...model.alerts, message.instance] })
            : step(model)
        // A body naming its own tab (`''` gives the kind's back) or keeping its own state in its params, merged over the
        // ones it has: both are kept with the layout.
        const own = Bodies.panelChangeOf(message.event)
        if (own !== undefined) {
          const panel = model.layout.panels[message.instance]
          if (panel === undefined) return step(model)
          if (own._tag === 'PanelMoved') return movedTo(model, panel, own.params)
          const params = own._tag === 'ParamsChanged' ? { ...panel.params, ...own.params } : panel.params
          const title = own._tag === 'TitleChanged' ? own.title : (panel.title ?? '')
          return title === (panel.title ?? '') && JSON.stringify(params) === JSON.stringify(panel.params)
            ? step(model)
            : commit(model, Layouts.retargetPanel(model.layout, title === '' ? { panel: panel.id, params } : { panel: panel.id, params, title }))
        }
        const body = registry.loaded(message.body)
        // A body's event may ask for layout navigation (an island opening a thread); every other event is its own.
        const request = body === undefined ? undefined : Bodies.panelRequestOf(body, message.event)
        if (request === undefined) return step(model)
        // "In place": the pick opens in the body's own group and the body's panel closes (the new tab's launcher).
        const group = request.replace === true ? Object.values(model.layout.groups).find(each => each.panels.includes(message.instance)) : undefined
        if (request.background === true) return open(model, LayoutMessage.OpenedPanel({ kind: request.kind, params: request.params, background: true }))
        if (group !== undefined) {
          const opened = open(model, LayoutMessage.OpenedPanel({ kind: request.kind, params: request.params, to: { _tag: 'Center', group: group.id } }))
          return commit(opened.model, Layouts.closePanel(opened.model.layout, { panel: message.instance }), opened.commands)
        }
        // A slot item (a status chip, a header button) asking for a panel goes to the open one showing what it asks for
        // (owner round 33: "1/1 host" opened a second Fleet tab), as a VS Code status bar item reveals its view.
        const shown =
          model.layout.panels[message.instance] === undefined && request.beside !== true
            ? Layouts.panelOrder(model.layout).find(
                panel =>
                  panel.kind === request.kind &&
                  Object.entries(request.params).every(([key, value]) => JSON.stringify(panel.params[key]) === JSON.stringify(value)),
              )
            : undefined
        if (shown !== undefined)
          return commit(model, Layouts.activatePanel(model.layout, { panel: shown.id }), [FocusSelector.make({ selector: tabSelector(shown.id, model.phone) })])
        // "Open beside": a split right of the group the body was pressed in (a press focuses its group); a phone shows
        // one panel, so there it opens in place.
        const beside = request.beside === true && !model.phone ? openTarget(model) : undefined
        return open(
          model,
          beside === undefined
            ? LayoutMessage.OpenedPanel({ kind: request.kind, params: request.params })
            : LayoutMessage.OpenedPanel({ kind: request.kind, params: request.params, to: { _tag: 'Edge', group: beside, edge: 'right' }, move: true }),
        )
      },
      ResetLayout: () => step({ ...applied(model, defaultDocument()), preset: null }),
      AppliedDocument: message => step({ ...applied(model, message.document), preset: message.preset ?? null }),
      FocusedElement: () => step(model),
    })

  /** What the shell asks of the layout from its own update: each helper is the layout's own Message, applied. */
  const helpers = {
    droppedSource,
    open: (model: LayoutModel, input: Omit<Opened, '_tag'>) => layoutUpdate(model, LayoutMessage.OpenedPanel(input)),
    reset: (model: LayoutModel) => layoutUpdate(model, LayoutMessage.ResetLayout()),
    apply: (model: LayoutModel, document: LayoutDocument) => layoutUpdate(model, LayoutMessage.AppliedDocument({ document })),
    /** What this device's save writes for `model`: a host saving it at once (before the save delay) writes the same. */
    deviceDocument: deviceDocumentOf,
  }

  /**
   * What the key listener reads at each press: the newest Model's menu and zen. The listener itself never restarts, so a
   * key pressed right after a menu closed is not lost while a new listener loads its key table.
   */
  const keyState = { menuOpen: false, zen: false, closing: false }

  const layoutSubscriptions = <M>(model: LayoutModel, wrap: (message: LayoutMessage) => M): ReadonlyArray<Subscription.Subscription<M>> => {
    keyState.menuOpen = model.menu !== null
    keyState.zen = model.zen !== null
    keyState.closing = model.closing !== null
    return [
      Subscription.make('docklayout-viewport', mediaChanges(phoneQuery).pipe(Stream.map(phone => wrap(LayoutMessage.ChangedViewport({ phone }))))),
      // The window's own resize, which the breakpoint query above does not see: a strip narrows while the page
      // stays wider than a phone, and the shown tab has to come back into view. The stream outlives the Model it was
      // made from, so it reads the breakpoint at each resize: a captured `model.phone` would undo the query's switch.
      Subscription.make(
        'docklayout-resize',
        Stream.fromEventListener(window, 'resize').pipe(
          Stream.map(() => wrap(LayoutMessage.ChangedViewport({ phone: window.matchMedia(phoneQuery).matches }))),
        ),
      ),
      Subscription.make(
        'docklayout-kinds',
        callbackStream<number>(emit => registry.subscribe(() => emit(registry.version()))).pipe(
          Stream.map(version => wrap(LayoutMessage.ChangedKinds({ version }))),
        ),
      ),
      Subscription.make('docklayout-keys', keyCommands(keyState).pipe(Stream.map(wrap))),
      Subscription.make('docklayout-group-focus', groupPresses.pipe(Stream.map(press => wrap(LayoutMessage.PressedGroup(press))))),
      // A press that becomes a drag keeps its listeners: a restart would drop the moves still waiting on the first load.
      Subscription.make(
        'docklayout-gesture',
        [model.gesture.value === 'dragging' ? 'pressed' : model.gesture.value, model.gesture.context.path.join('.')],
        ([value, path]) => pointerMessages({ value, path }).pipe(Stream.map(wrap)),
      ),
      Subscription.make('docklayout-save', [model.revision, model.restored && model.revision > model.saved], ([revision, due]) =>
        due ? Stream.fromEffect(Effect.as(Effect.sleep(saveDelay), wrap(LayoutMessage.SaveDue({ revision })))) : Stream.empty,
      ),
    ]
  }

  return { layoutInit, layoutUpdate, layoutSubscriptions, helpers, registry }
}
