import { contribute } from '@notrecode/kernel/contribution'
import { Kernel } from '@notrecode/kernel/kernel-service'
import { threadsGet } from '@notrecode/threads/contracts'
import { Effect, Option } from 'effect'
import { agentContext } from '../context-contracts.ts'
import { contextReport } from '../context-report.ts'
import { assemblePrompt, newestOfCliThread } from '../context.ts'
import { AgentPresets } from '../presets.ts'
import { ThreadSettings } from '../thread-settings.ts'
import { dependencyFailure } from './run-common.ts'
import type { ContributionDomain } from './sources.ts'

/** `agent.context`: the prompt this thread's next turn would send, and how much of the model's window it fills. */
export const contextReportDomain: ContributionDomain = {
  file: 'context-report.ts',
  order: 13,
  build: sources =>
    Effect.succeed([
      contribute(agentContext).impl({
        name: 'native',
        strength: 'default',
        run: input =>
          Effect.gen(function* () {
            const { settings } = sources
            const kernel = yield* Kernel
            // The prompt this thread's next turn would send: its own agent, model, mode and compaction settings.
            const overrides = yield* ThreadSettings.overrides(input.threadId, ['agent', 'model', 'route', 'deferred', 'compaction', 'mode'])
            const named = ThreadSettings.agentFor(yield* settings.agent(input.agent ?? Option.getOrUndefined(overrides.agent)), overrides)
            const preset = yield* AgentPresets.presetFor(input.threadId, named.presetId)
            const agent = AgentPresets.withPreset(named, preset)
            // The route a turn would take too: the thread's own, else a person's start (the installation's route, else its
            // model) for an agent with no model of its own.
            const chosen = input.model ?? Option.getOrUndefined(overrides.model) ?? Option.getOrUndefined(overrides.route)?.model ?? preset?.model ?? undefined
            const started = chosen === undefined && agent.model === undefined ? ((yield* ThreadSettings.startRoute) ?? settings.startRoute)?.model : undefined
            const model = yield* sources.modelFor(agent, chosen ?? started)
            const thread = yield* kernel.invoke(threadsGet, { thread: input.threadId })
            const newest = input.summary === true ? yield* newestOfCliThread(input.threadId) : undefined
            const { prompt, messages } = yield* assemblePrompt({
              threadId: input.threadId,
              ...(newest === undefined ? {} : { messages: newest }),
              agent,
              model,
              memory: settings.memory,
              project: thread.project ?? undefined,
              role: preset?.memory === 'own' ? preset.id : undefined,
              mode: ThreadSettings.modeFor(settings, overrides),
              dropTools: settings.droppedTools(agent, model),
              frozen: settings.promptCache.enabled ? sources.prefixes : undefined,
            })
            const report = yield* contextReport({ threadId: input.threadId, prompt, messages, compaction: ThreadSettings.compactionFor(settings, overrides) })

            // The web's context meter draws only the figures; the prompt text it never shows was 878 kB per read.
            return input.summary === true ? { ...report, system: '', messages: [], tools: [] } : report
          }).pipe(Effect.catchTag('InstructionsError', dependencyFailure('instructions.resolve'))),
      }),
    ]),
}
