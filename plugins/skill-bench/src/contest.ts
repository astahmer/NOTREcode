import type { Contest, Match } from './contracts.ts'
import { Stats } from './stats.ts'

/** One duel of a contest as its ranking reads it. */
type Duel = Pick<Match, 'id' | 'a' | 'b' | 'verdict' | 'scoreDelta' | 'pairs' | 'winRate' | 'winRateLow' | 'winRateHigh'>

/** A pair's points for A: the judge's pick, else the higher score; a tie is half each. */
const pointsForA = (pair: Duel['pairs'][number]) => {
  const winner = pair.winner ?? (pair.aScore > pair.bScore ? 'a' : pair.aScore < pair.bScore ? 'b' : 'tie')
  return winner === 'a' ? 1 : winner === 'tie' ? 0.5 : 0
}

/** Who won the duel for the ranking: a lead the judge has not settled counts as open, the way the duel's own card shows it. */
const settled = (duel: Duel) => (Stats.judgeOpen(duel) ? 'unclear' : duel.verdict)

const percent = (value: number) => `${Math.round(value * 100)} %`

/**
 * The ranking of three or more players from their duels. Order is by share of points, then mean score; order alone
 * claims nothing. A winner is named only when it beat every other player beyond chance: one lucky duel out of many is
 * likely, all of them at once is not, so asking for every duel guards the claim against the number of comparisons.
 */
export class ContestRanking {
  static readonly of = (input: { readonly id: string; readonly duels: ReadonlyArray<Duel> }): Contest => {
    const players = new Map(input.duels.flatMap(duel => [[duel.a.player, duel.a] as const, [duel.b.player, duel.b] as const]))
    const ranking = [...players.values()]
      .map(side => {
        const own = input.duels.flatMap((duel): ReadonlyArray<{ readonly duel: Duel; readonly as: 'a' | 'b' }> =>
          duel.a.player === side.player ? [{ duel, as: 'a' }] : duel.b.player === side.player ? [{ duel, as: 'b' }] : [],
        )
        const points = own.flatMap(({ duel, as }) => duel.pairs.map(pair => (as === 'a' ? pointsForA(pair) : 1 - pointsForA(pair))))
        const won = own.filter(({ duel, as }) => settled(duel) === as).length
        const open = own.filter(({ duel }) => settled(duel) === 'unclear').length

        return {
          player: side.player,
          ...(side.source === undefined ? {} : { source: side.source }),
          points: points.length === 0 ? 0 : points.reduce((total, point) => total + point, 0) / points.length,
          score: side.score,
          runs: side.runs,
          passed: side.passed,
          costMicros: side.costMicros,
          millis: side.millis,
          won,
          lost: own.length - won - open,
          open,
        }
      })
      .toSorted((x, y) => y.points - x.points || y.score - x.score)
    const rivals = ranking.length - 1
    // Only one player can have beaten every other one.
    const winner = ranking.find(each => each.won === rivals)?.player ?? null
    const [top] = ranking
    const unbeaten = input.duels.flatMap(duel => {
      if (top === undefined) return []
      if (duel.a.player === top.player) return settled(duel) === 'a' ? [] : [duel.b.player]
      return duel.b.player === top.player && settled(duel) !== 'b' ? [duel.a.player] : []
    })
    const level = ranking.filter(each => each.points === top?.points && each.score === top.score)
    const summary = () => {
      if (winner !== null) return `${winner} beats all ${rivals} others beyond chance.`
      if (top === undefined) return 'Nothing was played.'
      const share = `${percent(top.points)} of the points`
      const standing =
        level.length > 1
          ? `${level.map(each => each.player).join(', ')} are level on ${share}`
          : `${top.player} leads with ${share}, still open or lost against ${unbeaten.join(', ')}`
      return `No player beats every other one beyond chance: ${standing}.`
    }

    return {
      id: input.id,
      ranking,
      duels: input.duels.map(duel => ({ id: duel.id, a: duel.a.player, b: duel.b.player, verdict: duel.verdict, scoreDelta: duel.scoreDelta })),
      winner,
      summary: summary(),
    }
  }

  /** The duel a reader opens first: the two best ranked, else the last played. */
  static readonly headline = <T extends { readonly a: { readonly player: string }; readonly b: { readonly player: string } }>(
    contest: Contest,
    duels: ReadonlyArray<T>,
  ): T | undefined => {
    const top = new Set(contest.ranking.slice(0, 2).map(each => each.player))
    return duels.find(duel => top.has(duel.a.player) && top.has(duel.b.player)) ?? duels.at(-1)
  }
}
