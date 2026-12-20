import { Effect, Queue, Stream } from 'effect'
import type { PaletteCommand } from './palette-command.ts'

/**
 * What the composer's pieces ask of each other and of the shell, outside their own Models: the `+` button opens the
 * menu of one composer (`menuId`, the menu host's id), a menu pick runs a page command the way a palette row does (the
 * shell's `PaletteCommandRan`), and a command that ran an operation on a thread says so, so a view showing what it
 * changed (the plan chip after `/plan`) reads it again.
 */
export type ComposerRequest =
  | { readonly _tag: 'OpenCommands'; readonly menuId: string }
  | { readonly _tag: 'RunPage'; readonly command: PaletteCommand }
  | { readonly _tag: 'Ran'; readonly threadId: string; readonly operation: string }

const listeners = new Set<(request: ComposerRequest) => void>()
const menus = new Map<string, () => void>()
/** The menu a `+` asked for while its composer's chunk was still loading: it opens once that menu binds. */
let unservedMenu: string | undefined

/**
 * Sends a request to every view listening now; one nobody listens to is dropped, as a click on nothing is. A `+` is the
 * exception: it shows before its menu's lazy chunk binds, so its press waits for that menu instead of being lost.
 */
export const composerRequest = (request: ComposerRequest) => {
  if (request._tag === 'OpenCommands') {
    const open = menus.get(request.menuId)
    unservedMenu = open === undefined ? request.menuId : undefined
    open?.()
    return
  }
  for (const listener of listeners) listener(request)
}

/** Every request from now on, for as long as the stream runs; a `+` press goes to `composerMenuOpens` instead. */
export const composerRequests: Stream.Stream<ComposerRequest> = Stream.callback<ComposerRequest>(queue =>
  Effect.acquireRelease(
    Effect.sync(() => {
      const listener = (request: ComposerRequest) => Queue.offerUnsafe(queue, request)
      listeners.add(listener)
      return listener
    }),
    listener => Effect.sync(() => listeners.delete(listener)),
  ),
)

/** Each `+` press for the menu `menuId`, including the one pressed before this menu bound. */
export const composerMenuOpens = (menuId: string): Stream.Stream<void> =>
  Stream.callback<void>(queue =>
    Effect.acquireRelease(
      Effect.sync(() => {
        const open = () => Queue.offerUnsafe(queue, undefined)
        menus.set(menuId, open)
        if (unservedMenu === menuId) {
          unservedMenu = undefined
          open()
        }
        return open
      }),
      open => Effect.sync(() => (menus.get(menuId) === open ? menus.delete(menuId) : undefined)),
    ),
  )
