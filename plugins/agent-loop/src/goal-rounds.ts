import { Kernel } from '@notrecode/kernel/kernel-service'
import type { Message } from '@notrecode/threads/contracts'
import { Effect, Option, Schema } from 'effect'
import { registered } from './registry.ts'

/** The extension part a goal round prompt carries (`GoalRules.roundPartKind` in the goals plugin). */
const roundKind = 'goals.round'

const RoundData = Schema.Struct({ goalId: Schema.String, round: Schema.Int })
const decodeRound = Schema.decodeUnknownOption(RoundData)

const GoalOfId = Schema.Struct({ goal: Schema.NullOr(Schema.Struct({ phase: Schema.String, rounds: Schema.Int })) })
const decodeGoal = Schema.decodeUnknownOption(GoalOfId)

/** The goal round a message is, or undefined when it is any other message. */
const goalRoundOf = (message: Message) => {
  for (const part of message.parts) {
    if (part._tag !== 'Extension' || part.kind !== roundKind) continue
    const data = decodeRound(part.data)
    if (Option.isSome(data)) return data.value
  }
  return undefined
}

/**
 * Drops a goal round prompt whose goal left `active` or has already moved past that round (a pause, then a resume's next
 * round), so a round posted before a pause is not delivered after it while a revision bump (an extend, a skip, a probe)
 * never drops the round prompt a running turn was claimed for. Other messages pass through, and a kernel without the
 * goals plugin keeps every message.
 */
export const liveGoalRounds = (messages: ReadonlyArray<Message>): Effect.Effect<ReadonlyArray<Message>, never, Kernel> =>
  Effect.gen(function* () {
    const rounds = messages.flatMap(message => {
      const round = goalRoundOf(message)
      return round === undefined ? [] : [{ id: message.id, goalId: round.goalId, round: round.round }]
    })
    if (rounds.length === 0 || !(yield* registered('goals.get'))) return messages
    const kernel = yield* Kernel
    const goals = new Map<string, { readonly phase: string; readonly rounds: number } | null>(
      yield* Effect.forEach(
        [...new Set(rounds.map(round => round.goalId))],
        goalId =>
          Effect.map(
            kernel.invokeEncoded('goals.get', { id: goalId }).pipe(Effect.option),
            (read): readonly [string, { readonly phase: string; readonly rounds: number } | null] => {
              const decoded = Option.isSome(read) ? decodeGoal(read.value) : Option.none()
              const goal = Option.isSome(decoded) ? decoded.value.goal : null
              return [goalId, goal === null ? null : { phase: goal.phase, rounds: goal.rounds }]
            },
          ),
        { concurrency: 'unbounded' },
      ),
    )
    const live = new Set(
      rounds
        .filter(round => {
          const goal = goals.get(round.goalId)
          if (goal === null || goal === undefined || goal.phase !== 'active') return false
          return round.round >= goal.rounds
        })
        .map(round => round.id),
    )

    return messages.filter(message => {
      const round = goalRoundOf(message)
      return round === undefined || live.has(message.id)
    })
  }).pipe(Effect.catchCause(cause => Effect.as(Effect.logDebug('goals.get failed; goal round messages pass through', cause), messages)))
