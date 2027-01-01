import { SelfImproveOptions } from './settings.ts'

/**
 * Self-improve (`improve.*`): collectors record friction (failed and slow calls, rejected approvals, retried runs,
 * human corrections) into the plugin's own SQLite tables; `improve.review` turns recurring signals into proposals.
 * On by default (owner, 2026-12-24): recording costs one row per friction event and stays in this installation. What
 * spends tokens or starts a turn is off until a person sets it: `review.enabled`, `retro.enabled`, `retroThread` and
 * `signalAdvice`.
 */
export const selfImproveBuiltin = {
  id: 'self-improve',
  description: 'Self-improve: records friction (failed and slow calls, rejected approvals, retries, corrections) and proposes fixes; model review is off by default.',
  enabledByDefault: true,
  config: SelfImproveOptions,
  manifest: {
    tags: ['agents', 'experimental'] as const,
    area: 'models' as const,
    name: 'Self-improve',
    capabilities: { operations: ['improve.*'] },
  },
  load: async (config: SelfImproveOptions) => {
    const { makeSelfImprovePlugin } = await import('./plugin.ts')
    return [makeSelfImprovePlugin(config)]
  },
}
