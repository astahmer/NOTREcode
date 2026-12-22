import { Context, Effect, Layer, Option, Queue, Schema, Stream } from 'effect'
import {
  focusedDraftProjectAttribute,
  focusedThreadAttribute,
  layoutAppsAttribute,
  layoutProjectsAttribute,
  layoutProjectScopeAttribute,
  scopedProjectAttribute,
  scopedTabProjectAttribute,
  shownPanelKindsAttribute,
} from './page-focus.ts'

const page = () => (typeof globalThis.document === 'undefined' ? undefined : globalThis.document.documentElement)

/**
 * The page's scoped project as a view reads it: `undefined` while project scope is off (and outside a page), `''` for
 * All, else the project's path. A view that follows the project shows its own dropdown while this is `undefined`.
 */
const current = (): string | undefined => page()?.getAttribute(scopedProjectAttribute) ?? undefined

/** Writes the scoped project: `undefined` turns scope off (the attribute goes). Only the bubblify plugin writes it. */
const set = (project: string | undefined): void => {
  const root = page()
  if (root === undefined) return
  if (project === undefined) root.removeAttribute(scopedProjectAttribute)
  else root.setAttribute(scopedProjectAttribute, project)
}

/** The value now first, then each change once; the observer is on before the first read, so no change is lost. */
const changes = Stream.callback<string | undefined>(queue =>
  Effect.acquireRelease(
    Effect.sync(() => {
      const read = () => Queue.offerUnsafe(queue, current())
      const observer = new MutationObserver(read)
      const root = page()
      if (root !== undefined) observer.observe(root, { attributes: true, attributeFilter: [scopedProjectAttribute] })
      read()
      return observer
    }),
    observer => Effect.sync(() => observer.disconnect()),
  ),
).pipe(Stream.changes)

/**
 * `changes` hands a reader the value at subscription first: a view mounts (and reads `current`) before its subscription
 * starts, and the bubbles may write the scope between the two (a page reload), so a reader that left that value out kept
 * the one it read at mount. A reader ignores a value equal to its own.
 */
export const scopedProject = {
  current,
  changes,
  set,
}

export class ScopedProject extends Context.Service<ScopedProject, typeof scopedProject>()('notrecode/web/ScopedProject') {
  /** The page's scoped project, for a component that follows it: provided with its other Commands. */
  static readonly layer = Layer.succeed(ScopedProject, scopedProject)
}

/** The page's attributes read as one value, now first and then on each change of any of them, each value once. */
const watched = <A>(attributes: ReadonlyArray<string>, read: () => A, key: (value: A) => string): Stream.Stream<A> =>
  Stream.callback<A>(queue =>
    Effect.acquireRelease(
      Effect.sync(() => {
        const offer = () => Queue.offerUnsafe(queue, read())
        const observer = new MutationObserver(offer)
        const root = page()
        if (root !== undefined) observer.observe(root, { attributes: true, attributeFilter: [...attributes] })
        offer()
        return observer
      }),
      observer => Effect.sync(() => observer.disconnect()),
    ),
  ).pipe(Stream.changesWith((left, right) => key(left) === key(right)))

/** What the focused tab names a project by: its thread (`''` for none) and, for a new-thread tab, its folder. */
export interface FocusedTab {
  readonly thread: string
  readonly draft: string
}

const tab = (): string | undefined => page()?.getAttribute(scopedTabProjectAttribute) ?? undefined

/** Writes the active tab's project beside the scoped one: `undefined` removes it. Only the bubbles write it. */
const setTab = (project: string | undefined): void => {
  const root = page()
  if (root === undefined) return
  if (project === undefined) root.removeAttribute(scopedTabProjectAttribute)
  else root.setAttribute(scopedTabProjectAttribute, project)
}

const layoutOn = (): boolean => page()?.hasAttribute(layoutProjectScopeAttribute) ?? false

const focusedTab = (): FocusedTab => ({
  thread: page()?.getAttribute(focusedThreadAttribute) ?? '',
  draft: page()?.getAttribute(focusedDraftProjectAttribute) ?? '',
})

const shownKinds = (): ReadonlyArray<string> => (page()?.getAttribute(shownPanelKindsAttribute) ?? '').split(' ').filter(kind => kind !== '')

const decodeStrings = Schema.decodeUnknownOption(Schema.fromJsonString(Schema.Array(Schema.String)))

/** The project paths the layout's bubbles show, in order; `undefined` while it names none (every project shows). */
const layoutProjects = (): ReadonlyArray<string> | undefined => {
  const value = page()?.getAttribute(layoutProjectsAttribute)
  return value === null || value === undefined ? undefined : Option.getOrUndefined(decodeStrings(value))
}

/** The panel kinds the layout's project apps name, in order; `undefined` while it names none (the registry's order). */
const layoutApps = (): ReadonlyArray<string> | undefined => {
  const value = page()?.getAttribute(layoutAppsAttribute)
  return value === null || value === undefined ? undefined : Option.getOrUndefined(decodeStrings(value))
}

/** What the layout shown asks of the projects column: whether it turns project scope on, and the projects it names. */
interface ShownLayout {
  readonly on: boolean
  readonly projects: ReadonlyArray<string> | undefined
}

const shownLayout = (): ShownLayout => ({ on: layoutOn(), projects: layoutProjects() })

/**
 * What the bubblify plugin reads to drive the scoped project (VP4, VP9): whether the layout shown turns scope on,
 * and the focused tab. `focusChanges` leaves the value at subscription out (a mount reads it with `focusedTab`).
 */
export const pageScope = {
  layoutOn,
  focusedTab,
  focusChanges: watched([focusedThreadAttribute, focusedDraftProjectAttribute], focusedTab, tab => `${tab.thread}\n${tab.draft}`).pipe(Stream.drop(1)),
  /** The active tab's project the bubbles last wrote (`undefined`: none): a remounted bubbles island keeps its ring. */
  tab,
  setTab,
  /** The panel kinds the page shows (the focused tab's, each side dock's shown view), now first, then each change. */
  shownKinds: watched([shownPanelKindsAttribute], shownKinds, kinds => kinds.join(' ')),
  /** The projects the layout's bubbles show (`undefined`: it names none, every project shows), written by the shell. */
  layoutProjects,
  /**
   * The layout's projects now, then each change: the value at subscription too, since the shell may write it between a
   * mount's own read and its subscription. A reader ignores a value equal to its own.
   */
  layoutProjectsChanges: watched([layoutProjectsAttribute], layoutProjects, projects => (projects === undefined ? '\u0000' : projects.join('\n'))),
  /** The project apps' order the layout names (`undefined`: it names none, the registry's order), written by the shell. */
  layoutApps,
  /**
   * The layout's project apps now, then each change: the value at subscription too, since the shell may write it
   * between a mount's own read and its subscription. A reader ignores a value equal to its own.
   */
  layoutAppsChanges: watched([layoutAppsAttribute], layoutApps, apps => (apps === undefined ? '\u0000' : apps.join('\n'))),
  /**
   * The layout's scope and its projects now, then each change of either, as one value: a layout applied changes them in
   * one pass of the shell, and a reader sees them together. The value at subscription comes too (a mount may have read
   * an older one); a reader ignores a value equal to its own.
   */
  shownLayoutChanges: watched([layoutProjectScopeAttribute, layoutProjectsAttribute], shownLayout, shown =>
    [String(shown.on), shown.projects === undefined ? '\u0000' : shown.projects.join('\n')].join('\u0001'),
  ),
}
