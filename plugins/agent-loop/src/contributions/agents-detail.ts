import { contribute } from '@notrecode/kernel/contribution'
import { Kernel } from '@notrecode/kernel/kernel-service'
import { threadsGet } from '@notrecode/threads/contracts'
import { Effect, Option } from 'effect'
import { agentsGet, agentsOfThread } from '../contracts.ts'
import { ThreadSettings } from '../thread-settings.ts'
import { describeAgent } from './agents.ts'
import type { ContributionDomain } from './sources.ts'

/** One agent by id, and the agent a thread's next turn runs: the loop's own rows, read as the Agents panel asks. */
export const agentsDetailDomain: ContributionDomain = {
  file: 'agents-detail.ts',
  order: 12,
  build: sources =>
    Effect.succeed([
      contribute(agentsGet).impl({
        name: 'configured',
        strength: 'default',
        run: input => Effect.flatMap(sources.settings.agent(input.id), agent => describeAgent(agent, sources.settings.startRoute?.model)),
      }),
      contribute(agentsOfThread).impl({
        name: 'configured',
        strength: 'default',
        run: input =>
          Effect.gen(function* () {
            const kernel = yield* Kernel
            yield* kernel.invoke(threadsGet, { thread: input.thread })
            // The agent `agent.run` picks when the caller names none: the thread's own, which may be another runtime's agent
            // the loop does not hold and so names by id alone, else the loop's own.
            const id = Option.getOrUndefined((yield* ThreadSettings.overrides(input.thread, ['agent'])).agent) ?? sources.settings.defaultAgentId

            const held = sources.settings.agents.find(agent => agent.id === id)
            return held === undefined ? { id } : { id, name: held.name, glyph: held.glyph, tone: held.tone ?? null }
          }),
      }),
    ]),
}
