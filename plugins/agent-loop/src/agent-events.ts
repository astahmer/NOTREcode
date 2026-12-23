import { type EventBusShape, EventTopic } from '@notrecode/events-bus'
import { AgentEvent } from './contracts.ts'

/** Partial turn updates on the event bus: every process sharing the bus backend sees them. */
export const agentEventsTopic = EventTopic.make({ name: 'agent.events', schema: AgentEvent })

/**
 * How every runner publishes on `agent.events`. A chunk of streamed text may wait for the ones beside it (the bus's
 * `batchMs`): nobody reads one chunk by itself, and a turn streams hundreds. A step, a call, an approval or the end of
 * the turn is delivered at once, after the text before it.
 */
export const publishAgentEvent = (bus: EventBusShape, event: AgentEvent) =>
  bus.publish(agentEventsTopic, event, { batched: event._tag === 'TextDelta' || event._tag === 'ReasoningDelta' })
