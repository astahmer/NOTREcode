import type { PanelBadge } from '@notrecode/runtime-contracts/ui'
import { PanelBadges } from '@notrecode/runtime-contracts/ui'
import { queryAnswers } from '@notrecode/web-plugin/query-answers'
import { Stream } from 'effect'
import type { KernelClient } from '../kernel-client.ts'

/**
 * Each badge's count as it changes (`PanelKind.badge`), from its query's answers (`query-answers.ts`, the status items'
 * read too): a failed read counts none. Loaded with the first count, not with the page (`panel-badges.ts`).
 */

/** A kind and the badge it declares. */
interface BadgeSource {
  readonly kind: string
  readonly badge: PanelBadge
}

/** One kind's count, as it changes. */
const countsOf = (
  source: BadgeSource,
): Stream.Stream<{ readonly kind: string; readonly count: number; readonly tone: 'accent' | 'danger' }, never, KernelClient> =>
  queryAnswers(source.badge).pipe(
    Stream.map(answer => {
      const count = answer === null ? 0 : PanelBadges.countOf(answer, source.badge.field)
      const urgent = answer !== null && source.badge.dangerField !== undefined && PanelBadges.countOf(answer, source.badge.dangerField) > 0
      return { kind: source.kind, count, tone: urgent ? ('danger' as const) : (source.badge.tone ?? 'accent') }
    }),
    Stream.changesWith((a, b) => a.count === b.count && a.tone === b.tone),
  )

/** Every badge's count, merged: one stream per kind, so a slow query holds back only its own pill. */
export const badgeCounts = (sources: ReadonlyArray<BadgeSource>) => Stream.mergeAll(sources.map(countsOf), { concurrency: 'unbounded' })
