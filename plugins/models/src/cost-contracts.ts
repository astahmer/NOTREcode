import { defineOperation } from '@notrecode/kernel/operation'
import { Schema } from 'effect'
import { Count } from './contracts.ts'

/** Beside `contracts.ts`, not in it: the SDK client bundle carries that whole file, and no client calls this one. */
export const modelsCatalogCost = defineOperation({
  id: 'models.catalog.cost',
  kind: 'query',
  exposure: ['default'],
  description:
    'An estimate of what token counts cost at public API prices, in micro-dollars; null without a known price.',
  input: Schema.Struct({
    calls: Schema.Array(
      Schema.Struct({
        provider: Schema.String,
        model: Schema.String,
        inputTokens: Count,
        cachedTokens: Count,
        cacheWriteTokens: Count,
        outputTokens: Count,
      }),
    ).annotate({ description: 'One per model; inputTokens includes cached and written ones.' }),
  }),
  output: Schema.Struct({
    /** One cost per entry, in the order asked. */
    costs: Schema.Array(Schema.NullOr(Count)),
    /** When the oldest price used was read (epoch milliseconds); null when none was. */
    pricedAt: Schema.NullOr(Schema.Int),
  }),
})
