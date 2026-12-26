import * as NodeServices from '@effect/platform-node/NodeServices'
import { agentInterrupt, agentRun, agentsList } from '@notrecode/agent-loop/contracts'
import { contribute } from '@notrecode/kernel/contribution'
import { type Invocation, withInvocation } from '@notrecode/kernel/invocation'
import { Kernel, type KernelShape } from '@notrecode/kernel/kernel-service'
import { definePlugin, type Plugin } from '@notrecode/kernel/plugin'
import { makeKernelWithBus } from '@notrecode/events-bus/testing'
import { temporaryDatabase } from '@notrecode/kernel-test/database'
import { human } from '@notrecode/kernel-test/invocation'
import { modelsConfig, modelsPlugin, type ModelsSettings, type ScriptedOptions, scriptedModels } from '@notrecode/models'
import { type RunState, runsGet } from '@notrecode/runs/contracts'
import { usageReport } from '@notrecode/runtime-contracts/usage'
import { messagesSend } from '@notrecode/threads/contracts'
import { threadsPlugin } from '@notrecode/threads'
import { Deferred, Effect, Layer, Ref, Schema } from 'effect'
import type { ThreadTitlesConfig } from '../src/config.ts'
import { threadTitlesPlugin } from '../src/index.ts'

export const alice = human('alice')
export const agentInvocation: Invocation = {
  participant: { id: 'claude', kind: 'agent', onBehalfOf: { id: 'alice', kind: 'human' } },
  scope: {},
  correlationId: 'turn-1',
}

interface FakeCliRun {
  readonly reply?: string
  readonly state?: RunState
  readonly reason?: string | null
  readonly pendingWait?: (typeof runsGet.output.Type)['pendingWait']
}

interface FakeCliControl {
  readonly kernel: KernelShape
  readonly interrupted: Effect.Effect<void>
  readonly runId: string
}

export interface FakeCliOptions {
  readonly agents?: ReadonlyArray<{ readonly id: string; readonly name?: string }>
  readonly costMicros?: number
  readonly onRun?: (input: typeof agentRun.input.Type, control: FakeCliControl) => Effect.Effect<FakeCliRun, never, Kernel>
}

export const fakeCli = (options: FakeCliOptions = {}) => {
  const calls: Array<typeof agentRun.input.Type> = []
  const runDetails = new Map<string, ReturnType<typeof runDetail>>()
  const status = new Map<string, Ref.Ref<{ cancelled: boolean; reason: string | null }>>()
  const waits = new Map<string, Deferred.Deferred<void>>()
  let next = 0

  const agents = Schema.decodeUnknownSync(agentsList.output)(
    (options.agents ?? [{ id: 'claude-code', name: 'Claude Code' }]).map(agent => ({
      id: agent.id,
      name: agent.name ?? agent.id,
      description: `${agent.id} CLI`,
      model: null,
      systemPrompt: '',
      tools: [],
      approvalMode: 'inherit' as const,
      maxSteps: null,
      isDefault: false,
      external: true,
      available: true,
    })),
  )

  const plugin = definePlugin({
    id: 'fake-cli',
    version: '1.0.0',
    operations: [agentsList, agentRun, agentInterrupt, runsGet, usageReport],
    setup: Effect.succeed([
      contribute(agentsList).impl({ name: 'fake', run: () => Effect.succeed(agents) }),
      contribute(agentRun).impl({
        name: 'fake',
        run: input =>
          Effect.gen(function* () {
            const kernel = yield* Kernel
            calls.push(input)
            const runId = input.runId ?? `fake-run-${++next}`
            const cancelled = yield* Ref.make<{ cancelled: boolean; reason: string | null }>({ cancelled: false, reason: null })
            const interrupted = yield* Deferred.make<void>()
            status.set(runId, cancelled)
            waits.set(runId, interrupted)
            const outcome =
              options.onRun === undefined
                ? { reply: 'Generated title' }
                : yield* options.onRun(input, { kernel, interrupted: Deferred.await(interrupted), runId })
            const stopped = yield* Ref.get(cancelled)
            const state: RunState = stopped.cancelled ? 'cancelled' : (outcome.state ?? 'completed')
            const reason = stopped.cancelled ? (stopped.reason ?? 'interrupted') : (outcome.reason ?? null)
            if (outcome.reply !== undefined && outcome.reply !== '' && state === 'completed')
              yield* kernel
                .invoke(messagesSend, { thread: input.threadId, parts: [{ _tag: 'Text', text: outcome.reply }] })
                .pipe(withInvocation(agentInvocation))
            runDetails.set(runId, runDetail(runId, input, state, reason, outcome.pendingWait ?? null))

            return { runId, started: true, state }
          }),
      }),
      contribute(agentInterrupt).impl({
        name: 'fake',
        run: input =>
          Effect.gen(function* () {
            const current = status.get(input.runId)
            if (current !== undefined) yield* Ref.set(current, { cancelled: true, reason: input.reason ?? 'interrupted' })
            const gate = waits.get(input.runId)
            if (gate !== undefined) yield* Deferred.succeed(gate, undefined)
            const existing = runDetails.get(input.runId)
            if (existing !== undefined)
              runDetails.set(input.runId, { ...existing, state: 'cancelled', reason: input.reason ?? 'interrupted', pendingWait: null })

            return { runId: input.runId, state: 'cancelled' as const }
          }),
      }),
      contribute(runsGet).impl({
        name: 'fake',
        run: input =>
          Effect.suspend(() => {
            const found = runDetails.get(input.runId)
            return found === undefined ? Effect.die(`fake CLI has no run ${input.runId}`) : Effect.succeed(found)
          }),
      }),
      contribute(usageReport).impl({
        name: 'fake',
        run: input =>
          Effect.succeed({
            groups:
              options.costMicros === undefined
                ? []
                : [
                    {
                      key: input.run ?? null,
                      calls: 1,
                      modelCalls: 1,
                      inputTokens: 0,
                      outputTokens: 0,
                      cachedTokens: 0,
                      cacheWriteTokens: 0,
                      reasoningTokens: 0,
                      costMicros: options.costMicros,
                      estimatedCalls: 0,
                    },
                  ],
          }),
      }),
    ]),
  })

  return { plugin, calls, runDetails, status, waits }
}

const runDetail = (
  runId: string,
  input: typeof agentRun.input.Type,
  state: RunState,
  reason: string | null,
  pendingWait: (typeof runsGet.output.Type)['pendingWait'],
) =>
  Schema.decodeUnknownSync(runsGet.output)({
    runId,
    kind: 'agent.turn',
    threadId: input.threadId,
    state,
    reason,
    pendingApproval: null,
    pendingWait,
    createdAt: 0,
    updatedAt: 0,
    input,
    output: null,
    pin: { identity: 'fake-cli', plugins: [] },
    activities: [],
    redrives: 0,
  })

export const titleKernel = <A, E, R>(options: {
  readonly config?: ThreadTitlesConfig
  readonly turns?: NonNullable<ScriptedOptions['turns']>
  readonly onPrompt?: (prompt: import('effect/ai').Prompt.Prompt) => void
  readonly modelsSettings?: ModelsSettings
  readonly cli?: ReturnType<typeof fakeCli>
  readonly plugins?: ReadonlyArray<Plugin<never>>
  readonly use: (kernel: KernelShape) => Effect.Effect<A, E, R>
}) =>
  Effect.gen(function* () {
    const models = modelsPlugin()
    const scripted = scriptedModels({
      provider: 'scripted',
      models: ['titler', 'other'],
      price: { inputPerMillion: 1_000_000, outputPerMillion: 1_000_000 },
      turns: options.turns ?? [],
      ...(options.onPrompt === undefined ? {} : { onPrompt: options.onPrompt }),
    })
    const kernel = yield* makeKernelWithBus([
      threadsPlugin,
      models,
      scripted,
      threadTitlesPlugin(options.config ?? {}),
      ...(options.cli === undefined ? [] : [options.cli.plugin]),
      ...(options.plugins ?? []),
    ]).pipe(options.modelsSettings === undefined ? effect => effect : Effect.provide(Layer.orDie(modelsConfig(options.modelsSettings))))

    return yield* options.use(kernel)
  }).pipe(Effect.provide(temporaryDatabase('threads.db')), Effect.provide(NodeServices.layer))
