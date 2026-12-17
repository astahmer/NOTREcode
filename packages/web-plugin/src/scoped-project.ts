import { Context, Effect, Layer, Queue, Stream } from 'effect'
import { scopedProjectAttribute } from './page-focus.ts'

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
