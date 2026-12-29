import { Mount } from '@effect/ui'
import { Effect, Queue, Stream } from 'effect'

export const lastIntersecting = (entries: ReadonlyArray<{ readonly isIntersecting?: boolean }>): boolean => entries.at(-1)?.isIntersecting ?? false

export const workspaceIsVisible = (
  doc: { readonly visibilityState: string },
  box: { readonly width: number; readonly height: number },
  intersecting: boolean,
): boolean => intersecting && doc.visibilityState !== 'hidden' && box.width > 0 && box.height > 0

export const WorkspaceVisibilityMount = Mount.makeStream('WorkspaceVisibilityMount', { args: {} }, (element: HTMLElement) =>
  Stream.callback<boolean>(queue =>
    Effect.gen(function* () {
      const doc = element.ownerDocument
      let intersecting = true
      const report = (): void => {
        const box = element.getBoundingClientRect()
        Queue.offerUnsafe(queue, workspaceIsVisible(doc, box, intersecting))
      }
      const observers: Array<{ disconnect: () => void }> = []

      // SAFETY: browsers put ResizeObserver on globalThis; a host without it has no such field and the check below skips it.
      const ResizeObserverCtor = (globalThis as { readonly ResizeObserver?: typeof ResizeObserver }).ResizeObserver
      if (ResizeObserverCtor !== undefined) {
        const resizeObserver = new ResizeObserverCtor(() => {
          report()
        })
        resizeObserver.observe(element)
        observers.push(resizeObserver)
      }

      // SAFETY: browsers put IntersectionObserver on globalThis; a host without it has no such field and the check below skips it.
      const IntersectionObserverCtor = (globalThis as { readonly IntersectionObserver?: typeof IntersectionObserver }).IntersectionObserver
      if (IntersectionObserverCtor !== undefined) {
        const intersectionObserver = new IntersectionObserverCtor(
          entries => {
            intersecting = lastIntersecting(entries)
            report()
          },
          { threshold: 0 },
        )
        intersectionObserver.observe(element)
        observers.push(intersectionObserver)
      }

      doc.addEventListener('visibilitychange', report)
      observers.push({ disconnect: () => doc.removeEventListener('visibilitychange', report) })
      report()
      yield* Effect.addFinalizer(() =>
        Effect.sync(() => {
          for (const observer of observers) {
            observer.disconnect()
          }
        }),
      )
    }),
  ),
)
