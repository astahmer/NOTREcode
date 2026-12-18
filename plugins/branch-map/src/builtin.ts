import { Schema } from 'effect'

const BranchMapConfig = Schema.Struct({
  windowDays: Schema.optionalKey(Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 90 }))).annotate({
    description: 'Parked branches untouched for longer than this many days leave the map; live ones always stay. Default 14.',
  }),
})
type BranchMapConfig = typeof BranchMapConfig.Type

/**
 * The `branch-map` built-in entry, as data. On by default: it stores nothing and runs nothing until the Branch map panel
 * or an agent reads it.
 */
export const branchMapBuiltin = {
  id: 'branch-map',
  description:
    "The Branch map panel: every agent's jj branch as one ray off main, stacks as columns, coloured by what it needs from you — an answer, a conflict fixed, a landing — with the details, the conversation and a finder one key away.",
  enabledByDefault: true,
  config: BranchMapConfig,
  manifest: {
    tags: ['ui', 'vcs'] as const,
    area: 'general' as const,
    name: 'Branch map',
    capabilities: { operations: ['branchMap.read', 'branchMap.counts'] },
  },
  load: async (config: BranchMapConfig) => {
    const { branchMapPlugin } = await import('./plugin.ts')
    return [branchMapPlugin(config)]
  },
}
