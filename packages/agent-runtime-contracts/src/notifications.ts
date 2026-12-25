import type { Participant } from '@notrecode/kernel/invocation'
import { NotificationKinds, type NotificationKind, notificationOccurrenceKey } from '@notrecode/runtime-contracts/notifications'
import { Schema } from 'effect'

/** The producer identity an external agent's terminal notification is published under. */
export const agentRuntimesProducer: Participant = { id: 'agent-runtimes', kind: 'service' }

/**
 * A CLI agent asked for attention with a terminal escape (OSC 9/99/777) while it ran a turn. The payload names the agent
 * and which escape of the turn it was, so a re-read cannot become a second row; never the output around it. It is its own
 * kind rather than the processes or shell one, because the subject is the agent and its thread, and a kind is declared by
 * exactly one producer.
 */
export const agentOscKind = NotificationKinds.define({
  id: 'agent.osc',
  title: 'An agent CLI asks for attention',
  look: { icon: 'bot', label: 'Agent' },
  version: 1,
  producer: 'agent-runtimes',
  severity: 'info',
  payload: Schema.Struct({
    agent: Schema.String.check(Schema.isMaxLength(200)),
    index: Schema.Int.check(Schema.isGreaterThanOrEqualTo(0)),
  }),
})

/** The kinds this producer owns, as a center registers them when it is composed with a runtime. */
export const agentRuntimeNotificationKinds: ReadonlyArray<{
  readonly kind: NotificationKind<unknown>
  readonly owner: { readonly id: string; readonly kind: Participant['kind']; readonly installation: string | null }
}> = [{ kind: agentOscKind, owner: { ...agentRuntimesProducer, installation: null } }]

/** One escape of one turn is one notice: the nth escape of the same run resolves to the same key. */
export const agentOscDedupeKey = (input: { readonly execution: string; readonly index: number }): string =>
  notificationOccurrenceKey({ kind: agentOscKind.id, execution: input.execution, index: input.index })

/** What one terminal notification from an external agent says, and who reads it. */
export interface AgentOsc {
  /**
   * Which source raised it: the durable run id of the turn, so two runs of the same agent are two occurrences and a
   * re-read of one run is still one. The agent's name is what the row shows, never what addresses it.
   */
  readonly execution: string
  /** The agent the escape came from, as `agent.external` names it. */
  readonly agent: string
  readonly thread: string
  /** The human the turn runs for, by id: the audience a center resolves to that person. */
  readonly recipient: { readonly id: string }
  /** Which escape of this run it is. */
  readonly index: number
  readonly title: string
  readonly body: string
}
