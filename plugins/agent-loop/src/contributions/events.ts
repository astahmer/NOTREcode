import { contribute } from '@notrecode/kernel/contribution'
import { Effect, Stream } from 'effect'
import { type AgentEvent, agentEvents } from '../contracts.ts'
import type { ContributionDomain } from './sources.ts'

/** What a reader of `detail: 'steps'` gets of an event: no delta, and a tool call without the input it was given. */
const isStep = (event: AgentEvent) => event._tag !== 'TextDelta' && event._tag !== 'ReasoningDelta'
const withoutInput = (event: AgentEvent): AgentEvent => (event._tag === 'ToolCalled' ? { ...event, input: null } : event)

/** `agent.events`: the loop's partial turn updates, filtered to one run or thread, resumable from an offset. */
export const eventsDomain: ContributionDomain = {
  file: 'events.ts',
  order: 18,
  build: sources =>
    Effect.succeed([
      contribute(agentEvents).impl({
        name: 'live',
        run: input =>
          Stream.unwrap(
            Effect.map(sources.subscribeEvents(input.after), deliveries =>
              deliveries.pipe(
                Stream.filter(
                  delivery =>
                    delivery._tag === 'Lagged' ||
                    ((input.runId === undefined || delivery.value.runId === input.runId) &&
                      (input.threadId === undefined || delivery.value.threadId === input.threadId) &&
                      (input.detail === undefined || isStep(delivery.value))),
                ),
                Stream.map(delivery =>
                  delivery._tag === 'Lagged'
                    ? delivery
                    : {
                        _tag: 'Delivery' as const,
                        cursor: delivery.offset,
                        event: input.detail === undefined ? delivery.value : withoutInput(delivery.value),
                      },
                ),
              ),
            ),
          ),
      }),
    ]),
}
