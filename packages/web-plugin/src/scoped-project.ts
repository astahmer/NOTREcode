import { Context, Effect, Layer, Option, Queue, Schema, Stream } from 'effect'
import {
  focusedDraftProjectAttribute,
  focusedThreadAttribute,
  layoutProjectScopeAttribute,
  scopedProjectAttribute,
  scopedTabProjectAttribute,
  shownPanelKindsAttribute,
  viewIdAttribute,
  viewProjectsAttribute,
} from './page-focus.ts'

const page = () => (typeof globalThis.document === 'undefined' ? undefined : globalThis.document.documentElement)

/**
 * The page's scoped project as a view reads it: `undefined` while project scope is off (and outside a page), `''` for
 * All, else the project's path. A view that follows the project shows its own dropdown while this is `undefined`.
 */
const current = (): string | undefined => page()?.getAttribute(scopedProjectAttribute) ?? undefined

/** Writes the scoped project: `undefined` turns scope off (the attribute goes). Only the project-scope plugin writes it. */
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
 * `switches(toMessage)`: each later change as a message, the value at subscription left out (a mount reads it with
 * `current`). What a panel that follows the project subscribes to instead of its own project dropdown.
 */
export const scopedProject = {
  current,
  changes,
  set,
  switches: <A>(toMessage: (project: string | undefined) => A): Stream.Stream<A> => changes.pipe(Stream.drop(1), Stream.map(toMessage)),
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

const decodeViewProjects = Schema.decodeUnknownOption(Schema.fromJsonString(Schema.Array(Schema.String)))

/** The active view's project paths in its order; `undefined` while no view names any (views off, or the plugin off). */
const viewProjects = (): ReadonlyArray<string> | undefined => {
  const value = page()?.getAttribute(viewProjectsAttribute)
  return value === null || value === undefined ? undefined : Option.getOrUndefined(decodeViewProjects(value))
}

/** The id of the view whose projects the page names; `undefined` while it names none. */
const viewId = (): string | undefined =>
  page()?.hasAttribute(viewProjectsAttribute) === true ? (page()?.getAttribute(viewIdAttribute) ?? undefined) : undefined

/**
 * Writes the active view's projects and its id (`view`): `undefined` or none removes both. Only the views plugin's bar
 * writes them. The id goes first, so a reader woken by the projects finds the view they belong to.
 */
const setViewProjects = (projects: ReadonlyArray<string> | undefined, view?: string): void => {
  const root = page()
  if (root === undefined) return
  if (projects === undefined || projects.length === 0) {
    root.removeAttribute(viewProjectsAttribute)
    root.removeAttribute(viewIdAttribute)
    return
  }
  if (view === undefined) root.removeAttribute(viewIdAttribute)
  else root.setAttribute(viewIdAttribute, view)
  root.setAttribute(viewProjectsAttribute, JSON.stringify(projects))
}

/** The view the page names projects for: its id (`undefined`: not named) and its projects. */
interface ShownView {
  readonly view: string | undefined
  readonly projects: ReadonlyArray<string> | undefined
}

const shownView = (): ShownView => ({ view: viewId(), projects: viewProjects() })

/**
 * What the project-scope plugin reads to drive the scoped project (VP4, VP9): whether the layout shown turns scope on,
 * and the focused tab. Each `changes` leaves the value at subscription out (a mount reads it with the plain reader).
 */
export const pageScope = {
  layoutOn,
  layoutChanges: watched([layoutProjectScopeAttribute], layoutOn, String).pipe(Stream.drop(1)),
  focusedTab,
  focusChanges: watched([focusedThreadAttribute, focusedDraftProjectAttribute], focusedTab, tab => `${tab.thread}\n${tab.draft}`).pipe(Stream.drop(1)),
  /** The active tab's project the bubbles last wrote (`undefined`: none): a remounted bubbles island keeps its ring. */
  tab,
  setTab,
  /** The panel kinds the page shows (the focused tab's, each side dock's shown view), now first, then each change. */
  shownKinds: watched([shownPanelKindsAttribute], shownKinds, kinds => kinds.join(' ')),
  /** The active view's projects (`undefined`: no view names any, every project shows), written by the views plugin. */
  viewProjects,
  viewId,
  setViewProjects,
  /** Each later change of the view's projects; a mount reads the value now with `viewProjects`. */
  viewProjectsChanges: watched([viewProjectsAttribute], viewProjects, projects => (projects === undefined ? '\u0000' : projects.join('\n'))).pipe(
    Stream.drop(1),
  ),
  /** Each later change of the view's id or projects, which reorders them; a mount reads the value now with `viewId`. */
  shownViewChanges: watched([viewProjectsAttribute, viewIdAttribute], shownView, shown =>
    shown.projects === undefined ? '\u0000' : `${shown.view ?? ''}\u0000${shown.projects.join('\n')}`,
  ).pipe(Stream.drop(1)),
}
