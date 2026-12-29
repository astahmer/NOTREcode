import { Schema } from 'effect'
import type { DateTime } from 'effect'
import { ForgeHost } from './forge-repository.ts'

export const ForgeRateLimit = Schema.Struct({
  host: ForgeHost,
  resource: Schema.String,
  limit: Schema.Int,
  remaining: Schema.Int,
  resetAt: Schema.DateTimeUtcFromString,
})
export type ForgeRateLimit = typeof ForgeRateLimit.Type

const backgroundReadFloor = 0.1

export const allowsBackgroundRead = (rateLimit: ForgeRateLimit, now: DateTime.Utc): boolean =>
  now.epochMilliseconds >= rateLimit.resetAt.epochMilliseconds || rateLimit.remaining >= rateLimit.limit * backgroundReadFloor
