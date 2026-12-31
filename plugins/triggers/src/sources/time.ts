import type { MissedPolicy } from '@notrecode/runtime-contracts/trigger-spec'
import { Clock, Cron, Duration, Effect, Option, Result, Schema, Stream } from 'effect'
import type { SourceEvent } from '../contracts.ts'
import { Durations } from '../duration.ts'
import { SourceEnd, triggerSource } from '../source.ts'
import { TimeSchedule } from '../time-schedule.ts'

const { lastOf, parseCron } = TimeSchedule

const fired = (due: number, summary: string) =>
  Effect.map(Clock.currentTimeMillis, (now): SourceEvent => ({
    key: `timer:${due}`,
    subject: null,
    summary,
    data: { due, firedAt: now },
    cursor: { last: due },
  }))

/** What a timer or cron event carries: the instant it fired for, and when. */
const TimeEventData = Schema.Struct({ due: Schema.Number, firedAt: Schema.Number })

/** Sleeps on `Clock` until `due` (a past instant does not sleep), so `TestClock` drives every timer. */
const sleepUntil = (due: number) => Effect.flatMap(Clock.currentTimeMillis, now => Effect.sleep(Duration.millis(Math.max(0, due - now))))

/**
 * One event per due instant. A repeating source that missed several instants while nothing ran fires once, for the
 * latest one, then continues on schedule (the same catch-up rule cron uses); `onMissed: 'skip'` instead moves its saved
 * position to that latest missed instant without firing.
 */
const schedule = (options: {
  readonly first: number
  readonly next: (due: number) => number | undefined
  readonly summary: (due: number) => string
  readonly onMissed: MissedPolicy
}) =>
  Stream.paginate(Option.some(options.first), (current: Option.Option<number>) =>
    Option.match(current, {
      onNone: () => Effect.succeed([[SourceEnd.event('its time has passed')], Option.none<Option.Option<number>>()] as const),
      onSome: initial =>
        Effect.gen(function* () {
          yield* sleepUntil(initial)
          const now = yield* Clock.currentTimeMillis
          let due = initial
          for (let next = options.next(due); next !== undefined && next <= now; next = options.next(due)) due = next
          const following = Option.some(Option.fromUndefinedOr(options.next(due)))
          if (due !== initial && options.onMissed === 'skip') {
            // The missed instants are not replayed: one checkpoint moves the saved position to the latest of them.
            const skipped: SourceEvent = {
              key: `timer:${due}`,
              subject: null,
              summary: `${options.summary(due)} (skipped the missed ones)`,
              data: { due, firedAt: now },
              cursor: { last: due },
              checkpoint: true,
            }
            return [[skipped], following] as const
          }
          const event = yield* fired(due, options.summary(due))

          return [[event], following] as const
        }),
    }),
  )

export const timerSource = triggerSource({
  type: 'timer',
  description:
    'A durable timer: once after a delay, once at an instant, or every interval. Survives restarts (the next due instant is computed from the trigger).',
  config: TimeSchedule.TimerConfig,
  eventData: TimeEventData,
  validate: (config: typeof TimeSchedule.TimerConfig.Type) => {
    const set = [config.after, config.at, config.every].filter(value => value !== undefined).length
    if (set !== 1) return 'set exactly one of after, at or every'
    if (config.after !== undefined && Durations.parse(config.after) === undefined)
      return `after: cannot read "${config.after}" as a duration (try 30m, 2h, 90s)`
    if (config.every !== undefined && Durations.parse(config.every) === undefined)
      return `every: cannot read "${config.every}" as a duration (try 30m, 2h, 90s)`
    if (config.at !== undefined && Durations.parseInstant(config.at) === undefined)
      return `at: cannot read "${String(config.at)}" as epoch millis or an ISO date`
    return null
  },
  describe: config => {
    if (config.every !== undefined) return { summary: `every ${Durations.describe(Durations.parse(config.every) ?? 0)}` }
    if (config.at !== undefined) return { summary: `at ${new Date(Durations.parseInstant(config.at) ?? 0).toISOString()}`, once: true }
    return { summary: `after ${Durations.describe(Durations.parse(config.after ?? '') ?? 0)}`, once: true }
  },
  events: (config, context) => {
    const last = lastOf(context.cursor)
    const onMissed = context.onMissed ?? 'latest'
    if (config.every !== undefined) {
      const every = Durations.parse(config.every) ?? 60_000
      return schedule({
        first: (last ?? context.createdAt) + every,
        next: due => due + every,
        summary: () => `every ${Durations.describe(every)}`,
        onMissed,
      })
    }
    if (last !== undefined) return Stream.succeed(SourceEnd.event('its time has passed'))
    const due =
      config.at !== undefined ? (Durations.parseInstant(config.at) ?? context.createdAt) : context.createdAt + (Durations.parse(config.after ?? '') ?? 0)
    const summary = config.at !== undefined ? `it is ${new Date(due).toISOString()}` : `${Durations.describe(due - context.createdAt)} elapsed`
    return schedule({ first: due, next: () => undefined, summary: () => summary, onMissed: 'latest' })
  },
})

export const cronSource = triggerSource({
  type: 'cron',
  description: 'A cron schedule. After downtime only the latest missed occurrence runs.',
  config: TimeSchedule.CronConfig,
  eventData: TimeEventData,
  validate: config => Result.match(parseCron(config), { onFailure: error => `cannot parse "${config.expression}": ${error.message}`, onSuccess: () => null }),
  describe: config => ({ summary: `cron ${config.expression}${config.tz === undefined ? '' : ` (${config.tz})`}` }),
  events: (config, context) =>
    Result.match(parseCron(config), {
      onFailure: () => Stream.never,
      onSuccess: cron => {
        const after = lastOf(context.cursor) ?? context.createdAt
        return schedule({
          first: Cron.next(cron, after).getTime(),
          next: due => Cron.next(cron, due).getTime(),
          summary: () => `cron ${config.expression}`,
          onMissed: context.onMissed ?? 'latest',
        })
      },
    }),
})
