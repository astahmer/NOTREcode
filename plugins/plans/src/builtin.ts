import { Schema } from 'effect'

const PlansConfig = Schema.Struct({
  /** Step rounds a plan gets when a step's `loop` names none. Default 20, capped at 256 like a goal. */
  defaultStepRounds: Schema.optionalKey(Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 256 }))).annotate({
    description: 'Step rounds a plan gets when a step’s `loop` names none. Default 20.',
  }),
  /** Consecutive rounds a step may produce nothing new before it parks as stalled. Default 3. */
  stallRounds: Schema.optionalKey(Schema.Int.check(Schema.isBetween({ minimum: 2, maximum: 50 }))).annotate({
    description: 'Consecutive rounds a step may produce nothing new before it parks. Default 3.',
  }),
})

/**
 * The `plans` built-in entry, as data (the runtime builds the registry entry from it, `distribution-entries.ts`). Plans
 * (`plans.*`): ordered steps, each an instruction plus a win condition the kernel can check, run as one durable
 * `plan.run`. On by default because it costs nothing until a plan exists: no table is read and no step runs before
 * `plans.start`. A goal is the degenerate plan of one judged step; `goals` stays its own plugin, and a profile enables
 * whichever it wants.
 */
export const plansBuiltin = {
  id: 'plans',
  description: 'Plans: ordered steps with a condition each (checks, a judge, a person, an event), a durable run, rounds and a budget.',
  enabledByDefault: true,
  config: PlansConfig,
  manifest: {
    tags: ['agents'] as const,
    area: 'models' as const,
    requires: { plugins: ['threads', 'runs', 'decide'] },
    capabilities: { operations: ['plans.*'] },
  },
  load: async () => [(await import('./plugin.ts')).plansPlugin()],
}
