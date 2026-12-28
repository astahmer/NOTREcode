import { agentEvents, agentRun, agentsList } from '@notrecode/agent-loop/contracts'
import { agentPrompt, PromptParts } from '@notrecode/agent-loop/prompt'
import { agentReading, type AgentReads, agentReads } from '@notrecode/web-plugin/agent-reads'
import { Effect, Schema, Stream } from 'effect'

const messageParts = Schema.decodeUnknownEffect(PromptParts)

const turnOf = (input: Parameters<AgentReads['run']>[1]) => ({
  threadId: input.threadId,
  ...(input.agent === undefined ? {} : { agent: input.agent }),
  ...(input.model === undefined ? {} : { model: input.model }),
  ...(input.route === undefined || input.route === null ? {} : { route: input.route }),
  ...(input.modelPicked === undefined ? {} : { modelPicked: input.modelPicked }),
  ...(input.reasoningEffort === undefined ? {} : { reasoningEffort: input.reasoningEffort }),
  ...(input.idempotencyKey === undefined ? {} : { idempotencyKey: input.idempotencyKey }),
})

/**
 * The agent loop as the thread view reads it (`@notrecode/web-plugin/agent-reads`), for the calls a recorded web session
 * makes (`scene.ts`). The shell names that view when it mounts; the replay page never mounts the shell, and without it the
 * view's empty reads stop the fold at the first recorded run. Each read goes through the plugin's own operation, as the
 * shell's does, so the recording answers the same call it captured.
 */
export const provideRecordedReads = (): void =>
  agentReads.provide({
    ...agentReads.of(),
    run: (client, input, options) => client.invoke(agentRun, turnOf(input), options),
    prompt: (client, input, options) =>
      messageParts(input.parts).pipe(
        Effect.flatMap(parts =>
          client.invoke(agentPrompt, { ...turnOf(input), parts, ...(input.annotations === undefined ? {} : { annotations: input.annotations }) }, options),
        ),
        Effect.catchTag('TurnNotStarted', error => Effect.succeed({ refused: error.cause })),
      ),
    events: (client, input, options) =>
      client.stream(agentEvents, input, options).pipe(
        Stream.map(agentReading),
        Stream.filter(reading => reading !== undefined),
      ),
    agents: (client, input) => client.invoke(agentsList, input),
  })
