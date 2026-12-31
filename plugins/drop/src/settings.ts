import { Schema } from 'effect'

export const minTtlSeconds = 60
export const defaultTtlSeconds = 86_400
export const maxTtlSeconds = 604_800
export const defaultMaxBytes = 20 * 1024 * 1024

export const DropOptions = Schema.Struct({
  maxBytes: Schema.optionalKey(Schema.Int.check(Schema.isGreaterThanOrEqualTo(1_024))).annotate({
    description: 'Maximum file size in bytes. The artifact store may impose a smaller limit. Default: 20 MiB.',
  }),
  ttlSeconds: Schema.optionalKey(Schema.Int.check(Schema.isBetween({ minimum: minTtlSeconds, maximum: maxTtlSeconds }))).annotate({
    description: 'How long unconsumed drops last. Default: one day.',
  }),
  preview: Schema.optionalKey(Schema.Boolean).annotate({ description: 'Preview text drops in notifications. Off by default; never previews secrets.' }),
  receiveFrom: Schema.optionalKey(Schema.Literals(['known', 'ask', 'off'])).annotate({
    description: 'Consent policy for other installations: known senders, ask first, or off. Default: known.',
  }),
  /** Whether agents may open or accept secrets (a switch, never a reference). */
  agentSecrets: Schema.optionalKey(Schema.Boolean).annotate({ description: 'Allow agents to open or accept secrets. Off by default.' }),
})
export type DropOptions = typeof DropOptions.Type
