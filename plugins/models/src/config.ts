import { Context, Effect, Layer, Option, Schema } from 'effect'
import { ModelsSettings } from './settings.ts'

/** `models.*` settings, provided once at the entry point and shared by every generation. */
export class ModelsConfig extends Context.Service<ModelsConfig, ModelsSettings>()('notrecode/models/ModelsConfig') {}

/**
 * Provides settings after checking them against `ModelsSettings` (account ids, `secret:` references, prices), so a
 * literal key typed where a reference belongs fails at startup. Decode external files with the same schema.
 */
export const modelsConfig = (settings: ModelsSettings): Layer.Layer<ModelsConfig, Schema.SchemaError> =>
  Layer.effect(ModelsConfig, Schema.decodeEffect(ModelsSettings)(settings))

/**
 * What `models.retry` does when the settings leave it out: six more tries from 2 s, never waiting past 30 s — long enough
 * to outlast a provider's rate-limit window when parallel subagents share one account
 * (verification/evals/delegation-limits/README.md: 7/7 delegating runs failed on 429s with 2 tries from 1 s).
 */
export interface RetrySettings {
  readonly retries: number
  readonly baseDelayMillis: number
  readonly maxDelayMillis: number
}

const defaultRetry: RetrySettings = { retries: 6, baseDelayMillis: 2_000, maxDelayMillis: 30_000 }

export const retrySettings = (settings: ModelsSettings): RetrySettings => ({
  retries: settings.retry?.retries ?? defaultRetry.retries,
  baseDelayMillis: settings.retry?.baseDelayMillis ?? defaultRetry.baseDelayMillis,
  maxDelayMillis: settings.retry?.maxDelayMillis ?? defaultRetry.maxDelayMillis,
})

const noSettings: ModelsSettings = {}

/** Settings are optional: a scripted provider in a test needs none. */
export const currentSettings = Effect.map(
  Effect.serviceOption(ModelsConfig),
  Option.getOrElse(() => noSettings),
)
