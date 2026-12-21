import { assert, describe, it } from '@effect/vitest'
import { Stats } from '../src/stats.ts'

describe('match statistics', () => {
  it('bootstraps a paired difference the same way twice, and keeps under three pairs undecided', () => {
    const deltas = [0.5, 0.25, 0.75, 0.5, 0.25, 0.5]
    const first = Stats.pairedDelta(deltas)
    assert.deepStrictEqual(Stats.pairedDelta(deltas), first, 'seeded: a stored match reads back as shown')
    assert.closeTo(first.mean, 0.458, 0.001)
    assert.isAbove(first.low, 0)
    assert.isBelow(first.high, 0.75)
    assert.deepStrictEqual(Stats.pairedDelta([1, 1]), { mean: 1, low: -1, high: 1 })
    assert.deepStrictEqual(Stats.pairedDelta([]), { mean: 0, low: 0, high: 0 })
  })

  it('gives a Wilson interval that stays honest at small counts', () => {
    assert.isNull(Stats.wilson(0, 0))
    const three = Stats.wilson(3, 3)
    assert.strictEqual(three?.rate, 1)
    assert.isBelow(three?.low ?? 1, 0.5, 'three wins of three do not exclude chance')
    const twenty = Stats.wilson(18, 20)
    assert.isAbove(twenty?.low ?? 0, 0.5)
  })

  it('names a winner only when the evidence excludes chance, and none when score and judge disagree', () => {
    const wide = { low: -0.1, high: 0.3 }
    assert.strictEqual(Stats.verdict({ delta: wide, win: null }), 'unclear')
    assert.strictEqual(Stats.verdict({ delta: { low: 0.1, high: 0.3 }, win: null }), 'a')
    assert.strictEqual(Stats.verdict({ delta: wide, win: { low: 0.1, high: 0.4 } }), 'b')
    assert.strictEqual(Stats.verdict({ delta: { low: 0.1, high: 0.3 }, win: { low: 0.1, high: 0.4 } }), 'unclear')
  })

  it('rates players by Elo over pair outcomes, a tie half a win', () => {
    const board = Stats.elo([
      { a: 'tdd@aaaa', b: 'none', winner: 'a' },
      { a: 'tdd@aaaa', b: 'none', winner: 'a' },
      { a: 'tdd@bbbb', b: 'tdd@aaaa', winner: 'tie' },
    ])
    assert.deepStrictEqual(
      board.map(row => [row.player, row.wins, row.losses, row.ties]),
      [
        ['tdd@aaaa', 2, 0, 1],
        ['tdd@bbbb', 0, 0, 1],
        ['none', 0, 2, 0],
      ],
    )
    assert.closeTo(
      board.reduce((total, row) => total + row.rating, 0),
      3_000,
      1e-9,
      'Elo moves points, never makes them',
    )
    assert.closeTo(board[0]?.rating ?? 0, 1_029.13, 0.01, '+16, +14.53, then −1.40 for a tie with a lower-rated player')
  })

  it('splits Elo by match: each match moves its players by the updates elo makes, and they add up to the rating', () => {
    const games: Parameters<typeof Stats.eloChanges>[0] = [
      {
        id: 'm1',
        outcomes: [
          { a: 'tdd@aaaa', b: 'none', winner: 'a' },
          { a: 'tdd@aaaa', b: 'none', winner: 'a' },
        ],
      },
      { id: 'm2', outcomes: [{ a: 'tdd@bbbb', b: 'tdd@aaaa', winner: 'tie' }] },
    ]
    const changes = Stats.eloChanges(games)
    assert.deepStrictEqual(
      changes.map(each => [each.id, each.player]),
      [
        ['m1', 'tdd@aaaa'],
        ['m1', 'none'],
        ['m2', 'tdd@bbbb'],
        ['m2', 'tdd@aaaa'],
      ],
    )
    assert.closeTo(changes[0]?.change ?? 0, 30.53, 0.01, '+16 then +14.53')
    const board = Stats.elo(games.flatMap(game => game.outcomes))
    for (const row of board) {
      const sum = changes.filter(each => each.player === row.player).reduce((total, each) => total + each.change, 0)
      assert.closeTo(sum, row.rating - 1_000, 1e-9, `${row.player}: its changes sum to its rating less the start`)
    }
  })

  it('gives an Elo rating a margin that narrows with games and never reads a sweep as certain', () => {
    assert.strictEqual(Stats.eloMargin({ wins: 0, losses: 0, ties: 0 }), null)
    assert.strictEqual(Stats.eloMargin({ wins: 4, losses: 1, ties: 1 }), 321, '6 games at a 75 % share')
    assert.strictEqual(Stats.eloMargin({ wins: 24, losses: 8, ties: 4 }), 127, 'six times the games, about √6 narrower')
    assert.strictEqual(Stats.eloMargin({ wins: 6, losses: 0, ties: 0 }), 463, 'a sweep is held at a 90 % share, so it keeps a margin')
  })
})
