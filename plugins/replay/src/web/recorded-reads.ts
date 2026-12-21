import { agentEvents, agentRun, agentsList, isAgentProgress } from '@notrecode/agent-loop/contracts'
import { agentReads } from '@notrecode/web-plugin/agent-reads'
import { Stream } from 'effect'

/**
 * The agent loop as the thread view reads it (`@notrecode/web-plugin/agent-reads`), for the calls a recorded web session
 * makes (`scene.ts`). The shell names that view when it mounts; the replay page never mounts the shell, and without it the
 * view's empty reads stop the fold at the first recorded run. Each read goes through the plugin's own operation, as the
 * shell's does, so the recording answers the same call it captured.
 */
export const provideRecordedReads = (): void =>
  agentReads.provide({
    ...agentReads.of(),
    run: (client, input, options) =>
      client.invoke(
        agentRun,
        {
          threadId: input.threadId,
          ...(input.agent === undefined ? {} : { agent: input.agent }),
          ...(input.model === undefined ? {} : { model: input.model }),
          ...(input.route === undefined || input.route === null ? {} : { route: input.route }),
          ...(input.reasoningEffort === undefined ? {} : { reasoningEffort: input.reasoningEffort }),
          ...(input.idempotencyKey === undefined ? {} : { idempotencyKey: input.idempotencyKey }),
        },
        options,
      ),
    events: (client, input, options) =>
      client.stream(agentEvents, input, options).pipe(
        Stream.filter(isAgentProgress),
        Stream.map(delivery => ({ cursor: delivery.cursor, event: delivery.event })),
      ),
    agents: (client, input) => client.invoke(agentsList, input),
  })
