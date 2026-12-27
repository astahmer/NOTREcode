import type { Price, TokenUsage } from './contracts.ts'

/** Anthropic prices a 5-minute cache write at 1.25× base input; a provider that prices it differently sets the field. */
const cacheWritePrice = (price: Price) => price.cacheWritePerMillion ?? Math.round(price.inputPerMillion * 1.25)

/** A cache read costs the cached price; a cache write costs its own, above the uncached price. */
export const costMicros = (usage: TokenUsage, price: Price | undefined): number => {
  if (price === undefined) return 0
  const uncached = Math.max(0, usage.inputTokens - usage.cachedTokens - usage.cacheWriteTokens)
  const cachedPrice = price.cachedInputPerMillion ?? price.inputPerMillion
  return Math.round(
    (uncached * price.inputPerMillion +
      usage.cachedTokens * cachedPrice +
      usage.cacheWriteTokens * cacheWritePrice(price) +
      usage.outputTokens * price.outputPerMillion) /
      1_000_000,
  )
}
