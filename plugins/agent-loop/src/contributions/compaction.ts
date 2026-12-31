import { contribute } from '@notrecode/kernel/contribution'
import { Effect, Option } from 'effect'
import { compactThread } from '../compaction.ts'
import { contextCompact } from '../contracts.ts'
import { ForkOrigins } from '../fork-origin.ts'
import { AgentPresets } from '../presets.ts'
import { ThreadSettings } from '../thread-settings.ts'
import { dependencyFailure } from './run-common.ts'
import type { ContributionDomain } from './sources.ts'

/** `context.compact`: the thread's older turns folded into one summary, on its own agent and model. */
export const compactionDomain: ContributionDomain = {
  file: 'compaction.ts',
  order: 15,
  build: sources =>
    Effect.succeed([
      contribute(contextCompact).impl({
        name: 'summarize',
        strength: 'default',
        run: input =>
          Effect.gen(function* () {
            const { settings } = sources
            const overrides = yield* ThreadSettings.overrides(input.threadId, ['agent', 'model', 'route', 'compaction', 'mode'])
            const named = yield* settings.agent(input.agent ?? Option.getOrUndefined(overrides.agent))
            const preset = yield* AgentPresets.presetFor(input.threadId, named.presetId)
            const agent = AgentPresets.withPreset(named, preset)
            const model = yield* sources.modelFor(
              agent,
              input.model ?? Option.getOrUndefined(overrides.model) ?? Option.getOrUndefined(overrides.route)?.model ?? preset?.model ?? undefined,
            )
            const key = ForkOrigins.root({ threadId: input.threadId, origins: yield* ForkOrigins.of(input.threadId) })
            const cache = settings.promptCache.ttl === undefined ? { key } : { key, ttl: settings.promptCache.ttl }
            return yield* compactThread({
              threadId: input.threadId,
              agent,
              model,
              settings: ThreadSettings.compactionFor(settings, overrides),
              memory: settings.memory,
              force: input.force ?? false,
              idempotencyKey: input.idempotencyKey,
              measuredTokens: input.measuredTokens,
              role: preset?.memory === 'own' ? preset.id : undefined,
              mode: ThreadSettings.modeFor(settings, overrides),
              dropTools: settings.droppedTools(agent, model),
              frozen: settings.promptCache.enabled ? sources.prefixes : undefined,
              // The summary sends the thread's prefix, so it reads the cache the thread's last step wrote.
              cache: settings.promptCache.enabled ? cache : undefined,
            })
          }).pipe(Effect.catchTag(['InstructionsError', 'ModelError'], dependencyFailure('the compaction model call'))),
      }),
    ]),
}
