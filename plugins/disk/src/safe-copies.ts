import type { Leftover } from '@notrecode/leftovers/contracts'
import { Reasons } from '@notrecode/leftovers/reason'

/** The thread copies Leftovers would remove with nothing to lose: the one reclaimable set the panel, the notice and the headroom read. */
export const safeCopiesOf = (items: ReadonlyArray<Leftover>): ReadonlyArray<{ readonly id: string; readonly path: string }> =>
  items.flatMap(item =>
    item.removable && item.gone !== true && typeof item.path === 'string' && Reasons.isSafe(item) ? [{ id: item.id, path: item.path }] : [],
  )
