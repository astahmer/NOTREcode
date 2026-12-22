import { contribute } from '@notrecode/kernel/contribution'
import { definePlugin } from '@notrecode/kernel/plugin'
import { Effect } from 'effect'
import { decisionsActivity } from './activity.ts'
import { decisionsRecent } from './decisions-contracts.ts'
import { type AllowedPolicy, DecisionRing } from './decisions.ts'

export interface DecisionsOptions {
  /** Also keep `Allow` verdicts, sampled per call. Off by default: every guarded call would write a row. */
  readonly allowed?: AllowedPolicy
}

/** `decisions.recent` over the entry point's `DecisionRing`; `allowed` turns on allowed-verdict recording while it is loaded. */
export const makeDecisionsPlugin = (options: DecisionsOptions = {}) =>
  definePlugin({
    id: 'decisions',
    version: '1.0.0',
    operations: [decisionsRecent],
    setup: Effect.gen(function* () {
      const ring = yield* DecisionRing
      if (options.allowed !== undefined) yield* ring.allowAllowed(options.allowed)

      const persisted = ring.persisted
      return [
        contribute(decisionsRecent).impl({
          name: 'ring',
          run: input =>
            persisted === undefined ? Effect.sync(() => ({ entries: ring.recent(input.limit) })) : Effect.map(persisted(input.limit), entries => ({ entries })),
        }),
        ...decisionsActivity,
      ]
    }),
  })
