import type { TurnState, TurnSummary } from '../contracts.ts'

/**
 * The rail's marks are time groups, not one mark per turn (owner, 2026-12-22: a thread of hundreds of turns drew a column
 * of ticks nobody could aim at, and "i cant rly jump from 12h to 1h du matin easily"). A thread the rail carries whole
 * keeps a mark per turn; a longer one groups its turns by the finest time slot that still fits `RailTurns.marks` — as fine
 * as five minutes on a thread of a few dozen turns, as coarse as a year on one that spans years.
 *
 * What this took: Google Photos' and iOS Photos' scrubbers, which choose the label's granularity from the distance covered
 * and never draw more ticks than the strip carries; Slack's date-grouped jump list is the same idea one level up. GitHub's
 * file minimap and VS Code's overview ruler keep one mark per mark and let them collide when they are dense, which is what
 * made this rail unusable.
 */

/** A mark in the rail: one time group of turns, and the turn a press lands on. */
export interface RailGroup {
  readonly key: string
  /** The reader's own day the group starts on (`2026-12-22`): the day the rail names where it changes. */
  readonly day: string
  /** The oldest turn of the group: what a press jumps to. */
  readonly first: TurnSummary
  /** How many turns the group holds. */
  readonly turns: number
  /** The last turn's time (ms since the epoch), for a group's range (`13:00–13:25`). */
  readonly to: number
  /** Some turn of the group edited files: the mark is darker, as a changed turn always was. */
  readonly changed: boolean
  readonly failed: boolean
}

const minute = 60_000
const hour = 60 * minute

/** The slots a group may fall in, finest first: five minutes up to a year. */
const slots: ReadonlyArray<number> = [
  5 * minute,
  15 * minute,
  30 * minute,
  hour,
  3 * hour,
  6 * hour,
  12 * hour,
  24 * hour,
  7 * 24 * hour,
  30 * 24 * hour,
  365 * 24 * hour,
]

/** The coarsest slot there is, for a thread longer than the ladder reads. */
const coarsest = 365 * 24 * hour

/** How many marks a slot size draws over these turns: a turn joins the slot its time falls in. */
const marksIn = (turns: ReadonlyArray<TurnSummary>, size: number): number => {
  let marks = 0
  let slot = Number.NaN
  for (const turn of turns) {
    const next = Math.floor(turn.at / size)
    if (next === slot) continue
    slot = next
    marks += 1
  }
  return marks
}

/** The finest slot that keeps these turns within `most` marks. */
const slotFor = (turns: ReadonlyArray<TurnSummary>, most: number): number => slots.find(size => marksIn(turns, size) <= most) ?? coarsest

/** What a turn did, in the rail's words: a failure outranks a question, which outranks the tools the answer called. */
const kinds = { answered: 'Answered', edited: 'Edited files', commands: 'Ran commands', tools: 'Used tools' } satisfies Record<TurnState, string>

const grouped = (turns: ReadonlyArray<TurnSummary>, size: number): ReadonlyArray<RailGroup> => {
  const groups: Array<{ -readonly [K in keyof RailGroup]: RailGroup[K] }> = []
  for (const turn of turns) {
    const slot = String(Math.floor(turn.at / size))
    const last = groups.at(-1)
    if (last !== undefined && last.key === slot) {
      last.turns += 1
      last.to = turn.at
      last.changed = last.changed || turn.state === 'edited'
      last.failed = last.failed || turn.failed
      continue
    }
    groups.push({ key: slot, day: RailTurns.dayKey(turn.at), first: turn, turns: 1, to: turn.at, changed: turn.state === 'edited', failed: turn.failed })
  }
  return groups
}

/** The rail's pure logic: how its turns become marks, and the words a mark's kind is drawn with. */
export class RailTurns {
  /** How many marks the rail draws at most: what a column carries before its marks are smaller than a pointer. */
  static readonly marks = 40

  /** The reader's own day, as `2026-12-22`: what the rail compares to name the day where it changes. */
  static dayKey(at: number): string {
    const date = new Date(at)
    const month = String(date.getMonth() + 1).padStart(2, '0')
    const day = String(date.getDate()).padStart(2, '0')
    return `${String(date.getFullYear())}-${month}-${day}`
  }

  static kindOf(turn: { readonly state: TurnState; readonly failed: boolean; readonly question: boolean }): string {
    if (turn.failed) return 'Error'
    return turn.question ? 'Asked a question' : kinds[turn.state]
  }

  /**
   * The rail's marks for these turns, oldest first. Every turn falls in exactly one group: a group is one time slot of
   * turns, or a turn of its own, so a jump always lands on a turn and no turn is left out of the rail.
   */
  static groupsOf(turns: ReadonlyArray<TurnSummary>, options: { readonly most?: number } = {}): ReadonlyArray<RailGroup> {
    const most = options.most ?? RailTurns.marks
    // A thread the rail carries whole draws one mark per turn, as DSH's pill did: two turns a minute apart stay two marks.
    if (turns.length <= most)
      return turns.map(turn => ({
        key: String(turn.seq),
        day: RailTurns.dayKey(turn.at),
        first: turn,
        turns: 1,
        to: turn.at,
        changed: turn.state === 'edited',
        failed: turn.failed,
      }))
    return grouped(turns, slotFor(turns, most))
  }
}
