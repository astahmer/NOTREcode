import { Clock, Effect, Ref, Semaphore } from 'effect'
import type { Judge } from './scorers.ts'

/** Runs that take turns, in plan order, and the logins they hold while they play. */
export interface Lane<T> {
  readonly logins: ReadonlySet<string>
  readonly items: ReadonlyArray<T>
}

/**
 * Splits runs into lanes that can play at the same time: two runs that hold one login are always in one lane, since two
 * CLI turns on a login can race its token refresh and sign it out. A run that holds several logins joins their lanes
 * into one. Runs that hold none share a lane of their own.
 */
export const lanesOf = <T>(items: ReadonlyArray<T>, loginsOf: (item: T) => ReadonlyArray<string>): ReadonlyArray<Lane<T>> => {
  const lanes: Array<{ readonly keys: Set<string>; readonly at: Array<number> }> = []
  for (const [index, item] of items.entries()) {
    const logins = loginsOf(item)
    const keys = new Set(logins.length === 0 ? [''] : logins)
    const at = [index]
    for (const lane of lanes.filter(each => !each.keys.isDisjointFrom(keys))) {
      for (const key of lane.keys) keys.add(key)
      at.push(...lane.at)
      lanes.splice(lanes.indexOf(lane), 1)
    }
    lanes.push({ keys, at: at.toSorted((x, y) => x - y) })
  }

  return lanes
    .toSorted((x, y) => (x.at[0] ?? 0) - (y.at[0] ?? 0))
    .map(lane => ({ logins: new Set([...lane.keys].filter(key => key !== '')), items: lane.at.flatMap(index => items.slice(index, index + 1)) }))
}

/** The judge as one run uses it: what its own calls spent, and how long they waited for another run's turn. */
export interface JudgeSeat {
  readonly judge: Judge
  readonly spent: Effect.Effect<number>
  readonly waitedMillis: Effect.Effect<number>
}

/**
 * One judge shared by lanes: its calls take turns, so its budget is checked against what was really spent, and a run is
 * charged only for its own calls. A lane that plays on the judge's own login holds the turn for the whole run
 * (`holding`), so the judge never answers on a login a run is using.
 */
export const shareJudge = (bound: { readonly judge: Judge; readonly spent: Effect.Effect<number> }) =>
  Effect.gen(function* () {
    const turn = yield* Semaphore.make(1)
    const seat = (holdsTurn: boolean) =>
      Effect.gen(function* () {
        const own = yield* Ref.make(0)
        const waited = yield* Ref.make(0)
        const judge: Judge = request =>
          Effect.gen(function* () {
            const asked = yield* Clock.currentTimeMillis
            const call = Effect.gen(function* () {
              const from = yield* Clock.currentTimeMillis
              yield* Ref.update(waited, total => total + from - asked)
              const before = yield* bound.spent
              const verdict = yield* bound.judge(request)
              const after = yield* bound.spent
              yield* Ref.update(own, total => total + after - before)

              return verdict
            })
            return yield* holdsTurn ? call : turn.withPermits(1)(call)
          })
        const made: JudgeSeat = { judge, spent: Ref.get(own), waitedMillis: Ref.get(waited) }

        return made
      })
    const holding = <A, E, R>(run: Effect.Effect<A, E, R>) => turn.withPermits(1)(run)

    return { seat, holding }
  })
