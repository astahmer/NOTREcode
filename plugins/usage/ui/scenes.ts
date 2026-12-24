import { defineScenes } from '@notrecode/ui-scenes/contracts'

/**
 * The Usage plugin's meter line scenes (`src/ui/thread-meter.ts`, owner round 38): dshfiles' two pills, Thread
 * statistics and Token usage opened, and a phone. The thread-meter feature in `features.json` names them; the file lives
 * in the usage plugin folder that owns them.
 */

const threadUsage = {
  turns: 298,
  steps: 5327,
  tokens: 3_005_068_751,
  cacheHit: 97,
  costMicros: 1_177_430_000,
  uncachedInputTokens: 10_902,
  cachedInputTokens: 2_897_202_208,
  cacheWriteTokens: 103_976_176,
  outputTokens: 3_879_465,
  tokensPerSecond: 78.4,
}

const meterFixtures = [
  { operation: 'usage.thread', reply: { ok: true as const, output: threadUsage } },
  {
    operation: 'usage.threadTiming',
    reply: {
      ok: true as const,
      output: { llmMs: 39_660_000, toolMs: 114_000_000, turnMs: 150_000_000, activeMs: 118_000_000, ttftMs: 3_600, tokensPerSecond: 191.4 },
    },
  },
]

export default defineScenes({
  plugin: 'usage',
  scenes: [
    {
      id: 'usage-empty',
      label: 'Nothing measured yet: every meter count reads zero',
      state: 'empty',
      viewport: 'desktop',
      fixtures: [
        {
          operation: 'usage.thread',
          reply: {
            ok: true as const,
            output: {
              turns: 0,
              steps: 0,
              tokens: 0,
              cacheHit: 0,
              costMicros: 0,
              uncachedInputTokens: 0,
              cachedInputTokens: 0,
              cacheWriteTokens: 0,
              outputTokens: 0,
              tokensPerSecond: null,
            },
          },
        },
        {
          operation: 'usage.threadTiming',
          reply: { ok: true as const, output: { llmMs: 0, toolMs: 0, turnMs: 0, activeMs: 0, ttftMs: 0, tokensPerSecond: 0 } },
        },
      ],
    },
    {
      id: 'usage-loading',
      label: 'Reading the thread usage',
      state: 'loading',
      viewport: 'desktop',
      fixtures: [],
    },
    {
      id: 'usage-error',
      label: 'The thread usage read failed',
      state: 'error',
      viewport: 'desktop',
      fixtures: [
        { operation: 'usage.thread', reply: { ok: false, error: 'UsageStoreError: database is locked' } },
        { operation: 'usage.threadTiming', reply: { ok: false, error: 'UsageStoreError: database is locked' } },
      ],
    },
    {
      id: 'usage-meter-populated',
      label: 'The meter line: turns and steps, then tokens, cache hit and cost',
      state: 'populated',
      viewport: 'desktop',
      fixtures: meterFixtures,
    },
    {
      id: 'usage-meter-stats',
      label: 'Thread statistics: LLM time, tool time, time to first token, tokens per second',
      state: 'populated',
      viewport: 'desktop',
      fixtures: meterFixtures,
    },
    {
      id: 'usage-meter-tokens',
      label: 'Token usage: the exact total, cache hit, the four buckets and the cost',
      state: 'populated',
      viewport: 'desktop',
      fixtures: meterFixtures,
    },
    {
      id: 'usage-meter-phone',
      label: 'Token usage on a phone',
      state: 'phone',
      viewport: 'phone',
      fixtures: meterFixtures,
    },
  ],
})
