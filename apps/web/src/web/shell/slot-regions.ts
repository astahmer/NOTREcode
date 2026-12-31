import type { RegionPrefs } from './region-prefs.ts'

/**
 * `web.regions` as the slots a plugin's view draws read it (`slotItems`: a turn's footer, a message's meta): the item ids
 * each slot's entry hides. The shell's own regions arrange themselves from the same setting (`Regions`); these slots only
 * leave a hidden item out, so a pack or a person can hide a turn footer item the way they hide a status item.
 */
export interface SlotRegions {
  readonly hidden: (slot: string) => ReadonlySet<string>
  readonly version: () => number
  readonly subscribe: (listener: () => void) => () => void
}

/** A `SlotRegions` the shell sets from `web.regions` (`follow`), redrawing every slot that reads it. */
export const makeSlotRegions = (): SlotRegions & { readonly follow: (layout: Readonly<Record<string, RegionPrefs>>) => void } => {
  const none: ReadonlySet<string> = new Set()
  let hidden = new Map<string, ReadonlySet<string>>()
  let version = 0
  const listeners = new Set<() => void>()
  return {
    hidden: slot => hidden.get(slot) ?? none,
    version: () => version,
    subscribe: listener => {
      listeners.add(listener)
      return () => listeners.delete(listener)
    },
    follow: layout => {
      const next = new Map(
        Object.entries(layout).flatMap(([slot, prefs]) =>
          prefs.hidden === undefined || prefs.hidden.length === 0 ? [] : [[slot, new Set(prefs.hidden)] as const],
        ),
      )
      const same =
        next.size === hidden.size &&
        [...next].every(([slot, ids]) => {
          const known = hidden.get(slot)
          return known !== undefined && known.size === ids.size && [...ids].every(id => known.has(id))
        })
      if (same) return
      hidden = next
      version += 1
      for (const listener of listeners) listener()
    },
  }
}

/** The page's one `SlotRegions`, which `web.regions` sets (`shell-subscriptions.ts`). */
export const slotRegions = makeSlotRegions()
