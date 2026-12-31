import { contribute } from '@notrecode/kernel/contribution'
import { Effect, Option } from 'effect'
import { type AgentToolset, agentTools } from '../contracts.ts'
import { messagesThatLoadTools } from '../context.ts'
import { DeferredTools } from '../deferred.ts'
import { AgentPresets } from '../presets.ts'
import { ThreadSettings } from '../thread-settings.ts'
import type { ContributionDomain } from './sources.ts'

/** `agent.tools`: the toolset a turn on this thread is offered, and how much of the catalog it costs. */
export const toolsDomain: ContributionDomain = {
  file: 'tools.ts',
  order: 14,
  build: sources =>
    Effect.succeed([
      contribute(agentTools).impl({
        name: 'native',
        strength: 'default',
        run: input =>
          Effect.gen(function* () {
            const { settings } = sources
            // On a thread, the agent its next turn runs: the thread's own agent and its preset's tool policy.
            const threadId = input.threadId
            const overrides = threadId === undefined ? undefined : yield* ThreadSettings.overrides(threadId, ['agent', 'deferred'])
            const preset = threadId === undefined ? undefined : yield* AgentPresets.presetFor(threadId)
            const named = yield* settings.agent(input.agent ?? (overrides === undefined ? undefined : Option.getOrUndefined(overrides.agent)))
            const agent = overrides === undefined ? named : AgentPresets.withPreset(ThreadSettings.agentFor(named, overrides), preset)
            const messages = threadId === undefined ? [] : yield* messagesThatLoadTools(threadId)
            const resolved = yield* DeferredTools.resolve(agent, messages)

            const toolset: AgentToolset = {
              agent: agent.id,
              mode: resolved.mode,
              alwaysLoaded: DeferredTools.refsOf(resolved.alwaysLoaded),
              loaded: DeferredTools.refsOf(resolved.loaded),
              catalog: {
                size: resolved.catalogSize,
                estimatedTokens: resolved.catalogTokens,
                ...(input.catalog === true ? { operations: resolved.catalogIds } : {}),
              },
              offered: { tools: resolved.toolset.specs.length, estimatedTokens: DeferredTools.estimateTokens(resolved.toolset.specs) },
              oversized: resolved.oversized,
            }
            return toolset
          }),
      }),
    ]),
}
