import type { KernelClient } from '@notrecode/web-plugin/client'
import { Effect, Schema } from 'effect'
import { maxBytes } from './attachments.ts'

/** A page holds a file as one base64 string, and Chrome's longest string is about 512 million characters. */
export const pageMaxBytes = 380 * 1024 * 1024

const ConfiguredValue = Schema.Struct({ settings: Schema.Array(Schema.Struct({ value: Schema.Json })) })

/**
 * The largest file the composer takes: this installation's `artifacts.maxBytes`, read when files are added so a change
 * applies to the next one, up to what a page can hold. The store's default when the read fails or takes too long: the
 * server refuses what is over its own limit anyway.
 */
export const attachmentLimit = (client: KernelClient['Service']): Effect.Effect<number> =>
  client.invokeById('config.get', { key: 'artifacts.maxBytes' }, { readOnly: true }).pipe(
    Effect.flatMap(Schema.decodeUnknownEffect(ConfiguredValue)),
    Effect.map(({ settings }) => {
      const value = settings[0]?.value
      return typeof value === 'number' && value > 0 ? Math.min(value, pageMaxBytes) : maxBytes
    }),
    Effect.timeout('3 seconds'),
    Effect.catch(() => Effect.succeed(maxBytes)),
  )
