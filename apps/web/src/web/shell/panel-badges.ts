import type { BadgeCount } from '@notrecode/docklayout/ui/view'
import type { PanelBadge } from '@notrecode/runtime-contracts/ui'
import { Effect, Stream } from 'effect'

/**
 * The counts panel kinds draw on their rail item, tab and launcher row (`PanelKind.badge`). The count logic is the
 * plugin's (its query); the page only reads the number it names (`panel-badge-counts.ts`).
 */

/** A kind and the badge it declares. */
interface BadgeSource {
  readonly kind: string
  readonly badge: PanelBadge
}

/** The kinds that declare a badge, in registry order. */
const sourcesOf = (kinds: ReadonlyArray<{ readonly id: string; readonly badge?: PanelBadge | undefined }>): ReadonlyArray<BadgeSource> =>
  kinds.flatMap(kind => (kind.badge === undefined ? [] : [{ kind: kind.id, badge: kind.badge }]))

/** Every badge's count, merged: the reading loads with the first count, so a page with no badge never fetches it. */
const counts = (sources: ReadonlyArray<BadgeSource>) =>
  Stream.unwrap(Effect.promise(() => import('./panel-badge-counts.ts')).pipe(Effect.map(module => module.badgeCounts(sources))))

/**
 * A kind's pill as the layout draws it: its count and tone, nothing at 0. Before the plugins' kinds are registered the
 * count this device last saw stands in, so the pill is drawn with the page; once they are, a kind that declares no
 * badge (or no longer exists) draws none.
 */
const badgeOf = (options: {
  readonly counts: Readonly<Record<string, BadgeCount>>
  readonly id: string | undefined
  readonly kind: { readonly id: string; readonly badge?: PanelBadge | undefined } | undefined
  readonly registered: boolean
}): BadgeCount | undefined => {
  if (options.id === undefined) return undefined
  if (options.registered && options.kind?.badge === undefined) return undefined
  const badge = options.counts[options.id]
  if (badge === undefined || badge.count <= 0) return undefined
  // A badge whose tone follows its answer (`dangerField`) keeps the tone its count was read with.
  const declared = options.kind?.badge
  return { count: badge.count, tone: declared?.dangerField === undefined ? (declared?.tone ?? badge.tone) : badge.tone }
}

export class PanelBadgeCounts {
  static readonly sourcesOf = sourcesOf
  static readonly counts = counts
  static readonly badgeOf = badgeOf
}
