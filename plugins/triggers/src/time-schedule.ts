import { Cron, Option, Result, Schema } from 'effect'
import { Durations } from './duration.ts'
import { type Json, Template } from './template.ts'

/**
 * When a time source next fires, from the same config and cursor arithmetic the timer and cron sources sleep on. One
 * namespace class, so the source configs and the next-fire read stay one definition without a bag of module helpers.
 */
export class TimeSchedule {
  /** A timer's config: `after` or `at` fires once, `every` repeats. Shared by the source and the next-fire read. */
  static readonly TimerConfig = Schema.Struct({
    after: Schema.optionalKey(Schema.String).annotate({ description: 'Run once, this long after the trigger was created (`30m`, `2 hours`).' }),
    at: Schema.optionalKey(Schema.Union([Schema.Number, Schema.String])).annotate({ description: 'Run once at this instant (epoch millis or ISO date).' }),
    every: Schema.optionalKey(Schema.String).annotate({ description: 'Run repeatedly at this interval, counted from the trigger’s creation.' }),
  })

  /** A cron source's config: an expression and an optional time zone. */
  static readonly CronConfig = Schema.Struct({
    expression: Schema.NonEmptyString.annotate({ description: 'A cron expression (`0 9 * * 1-5`, optional seconds field).' }),
    tz: Schema.optionalKey(Schema.String).annotate({ description: 'IANA time zone; default UTC.' }),
  })

  /** The last instant a time source handled, from its persisted cursor. */
  static readonly lastOf = (cursor: Json | null): number | undefined => {
    const last = Template.fieldOf(cursor, 'last')
    return typeof last === 'number' ? last : undefined
  }

  static readonly parseCron = (config: typeof TimeSchedule.CronConfig.Type) => Cron.parse(config.expression, config.tz)

  /**
   * When a time source (`timer`, `cron`) next fires, epoch ms, or null when it has no upcoming fire (disabled, a
   * one-shot that already fired, or a source that is not on a clock). The same arithmetic the source sleeps on, so the
   * next fire the thread shows is the instant its supervisor wakes for.
   */
  static readonly nextFireAt = (input: {
    readonly source: { readonly type: string; readonly config: Json }
    readonly enabled: boolean
    readonly once: boolean
    readonly createdAt: number
    readonly cursor: Json | null
    readonly fires: number
    readonly now: number
  }): number | null => {
    if (!input.enabled) return null
    if (input.source.type === 'timer') {
      const config = decodeTimer(input.source.config)
      if (Option.isNone(config)) return null
      const last = TimeSchedule.lastOf(input.cursor)
      if (config.value.every !== undefined) {
        const every = Durations.parse(config.value.every)
        if (every === undefined) return null
        const first = (last ?? input.createdAt) + every
        if (first > input.now) return first
        return first + (Math.floor((input.now - first) / every) + 1) * every
      }
      if (last !== undefined || input.fires > 0) return null
      const due =
        config.value.at !== undefined
          ? Durations.parseInstant(config.value.at)
          : config.value.after === undefined
            ? undefined
            : input.createdAt + (Durations.parse(config.value.after) ?? Number.NaN)
      return due !== undefined && Number.isFinite(due) ? due : null
    }
    if (input.source.type === 'cron') {
      if (input.once && input.fires > 0) return null
      const config = decodeCron(input.source.config)
      if (Option.isNone(config)) return null
      return Result.match(TimeSchedule.parseCron(config.value), {
        onFailure: () => null,
        onSuccess: cron => {
          let due = Cron.next(cron, TimeSchedule.lastOf(input.cursor) ?? input.createdAt).getTime()
          while (due <= input.now) due = Cron.next(cron, due).getTime()
          return due
        },
      })
    }
    return null
  }
}

const decodeTimer = Schema.decodeUnknownOption(TimeSchedule.TimerConfig)
const decodeCron = Schema.decodeUnknownOption(TimeSchedule.CronConfig)
