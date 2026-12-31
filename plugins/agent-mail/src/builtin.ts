import { Schema } from 'effect'
import { WakeAdvice } from './wake-advice.ts'

const AgentMailConfig = Schema.Struct({
  /** Hops a mail exchange across three or more agents may take before a message is refused as a loop. Default 6. */
  maxDepth: Schema.optionalKey(Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 50 }))).annotate({
    description: 'Hops a mail exchange across three or more agents may take before a message is refused as a loop. Default 6.',
  }),
  /** Hops a mail exchange between two agents may take while each message says something new. Default 24. */
  maxPairDepth: Schema.optionalKey(Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 200 }))).annotate({
    description: 'Hops a mail exchange between two agents may take while each message says something new. Default 24.',
  }),
  /** Messages one sender may send to one address per window: a burst breaker, not a quota. Default 30 per 60 seconds. */
  rateLimit: Schema.optionalKey(
    Schema.Struct({
      max: Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 10_000 })),
      perSeconds: Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 604_800 })),
    }),
  ).annotate({ description: 'Messages one sender may send to one address per window: a burst breaker, not a quota. Default 30 per 60 seconds.' }),
  /** How long a woken recipient is followed for the `read` state. Default 600000 (10 minutes). */
  followMillis: Schema.optionalKey(Schema.Int.check(Schema.isBetween({ minimum: 1_000, maximum: 86_400_000 }))).annotate({
    description: 'How long a woken recipient is followed for the `read` state. Default 600000 (10 minutes).',
  }),
  /** Answers one mail takes before a further one is refused, so another installation cannot flood a mailbox thread. Default 3. */
  maxAnswers: Schema.optionalKey(Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 100 }))).annotate({
    description: 'Answers one mail takes before a further one is refused, so another installation cannot flood a mailbox thread. Default 3.',
  }),
  /** Whether a mail whose sender left `wake` unset is put to a judge first, so FYI mail is posted without a turn. Default `off`. */
  wakeAdvice: Schema.optionalKey(Schema.Literals(WakeAdvice.modes)).annotate({
    description:
      'Ask a judge (`decide.ask`) whether a mail needs its recipient now: `decide` posts FYI mail without starting a turn (read at the next one, never dropped), `off` always wakes. A sender’s explicit `wake` and replies are never judged. Default `off`, because it spends model tokens per mail.',
  }),
})
type AgentMailConfig = typeof AgentMailConfig.Type

/**
 * The `agent-mail` built-in entry, as data: direct messages between agents with delivery states (`agents.send`). On by
 * default like delegation: a message spends tokens only when an agent or a person sends one.
 */
export const agentMailBuiltin = {
  id: 'agent-mail',
  description:
    'Agents message each other: agents.send to an agent, thread, run, person or another installation’s shared agent; queued → delivered → read → answered.',
  enabledByDefault: true,
  config: AgentMailConfig,
  manifest: {
    tags: ['agents'] as const,
    area: 'models' as const,
    requires: { plugins: ['threads', 'runs'] },
    capabilities: { operations: ['agents.send', 'agents.read', 'agents.mail', 'agents.mail.watch'] },
  },
  // Imported lazily: a boot never evaluates the plugin until the entry is enabled.
  notificationKinds: async () => (await import('./notification.ts')).mailNotificationKinds,
  load: async (config: AgentMailConfig) => {
    const { agentMailPlugin } = await import('./plugin.ts')
    return [agentMailPlugin(config)]
  },
}
