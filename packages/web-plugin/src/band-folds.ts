import { Schema } from 'effect'
import { deviceStore } from './device-store.ts'

/**
 * The fold a person left a band in, above the composer (owner 2026-12-22: "a band the person folded opens again by itself
 * seconds later"). A band is mounted again on every turn's end, at each new run and on every redraw, and its own state
 * starts over there; so the fold is kept in this browser, per panel, per thread and per band. A page reload keeps it too,
 * and two panels of the same thread fold apart (AGENTS.md, Writing plugins 7).
 *
 * One store for every band: the subagents list, the queue, the goal, the automations, the workstream and the Working row
 * all read and write it through `BandFolds`, so there is one place to look when a fold misbehaves.
 */
const Folds = Schema.Record(Schema.String, Schema.Boolean)

const store = deviceStore('notrecode.band-folds', Folds, {})

/**
 * Where a band sits: the panel instance, the thread it shows, its own name (`subagents`, `queue`, `goal`…), and — for a
 * band each turn draws its own copy of — that turn. A finished turn's list keeps its own fold, so folding one turn's
 * subagents apart from the live list's, or from another turn's, holds when it mounts again (parent review 2026-12-22).
 */
export interface BandPlace {
  readonly panel: string
  readonly thread: string
  readonly band: string
  readonly turn?: string
}

const keyOf = (at: BandPlace): string => `${at.panel}\u0000${at.thread}\u0000${at.turn ?? ''}\u0000${at.band}`

export class BandFolds {
  /** The fold the person left this band in, or `null` for a band they never folded (its own default holds then). */
  static readonly kept = (at: BandPlace): boolean | null => store.read()[keyOf(at)] ?? null

  /** How many folds are kept: a few hundred panels, threads and runs. The oldest go first, so the store cannot grow for ever. */
  static readonly cap = 400

  /**
   * Keeps the person's fold: the band opens or closes the same way when it mounts again, in a new run or after a reload.
   * Each turn's own list adds a key, so the oldest folds are dropped once the store holds `cap` of them.
   */
  static readonly keep = (at: BandPlace, folded: boolean): void => {
    const kept = { ...store.read(), [keyOf(at)]: folded }
    const keys = Object.keys(kept)
    for (const oldest of keys.slice(0, Math.max(0, keys.length - BandFolds.cap))) delete kept[oldest]
    store.write(kept)
  }
}
