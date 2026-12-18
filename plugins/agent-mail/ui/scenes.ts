import { defineScenes } from '../../../tooling/ui-scenes/contracts.ts'
import type { Mail } from '../src/contracts.ts'

/**
 * The Agent messages panel (`plugins/agent-mail/src/ui/messages.ts`): no mail yet, the read in flight, a refused read,
 * and a conversation between two agents with an answered mail, a read one and a refused one, on a desktop and on a phone.
 */

const at = 1_796_490_000_000
const minute = 60_000

const mail = (over: Partial<Mail> & Pick<Mail, 'id' | 'body' | 'state'>): Mail => ({
  from: { id: 'agent:planner', kind: 'agent' },
  fromThread: 't-planner',
  to: 'agent:coder',
  toKind: 'agent',
  thread: 't-coder',
  agent: 'coder',
  replyTo: null,
  depth: 0,
  reason: null,
  messageId: null,
  runId: null,
  answerId: null,
  createdAt: at,
  deliveredAt: at + minute,
  readAt: null,
  answeredAt: null,
  ...over,
})

const conversation: ReadonlyArray<Mail> = [
  mail({
    id: 'm3',
    from: { id: 'agent:coder', kind: 'agent' },
    to: 'agent:reviewer',
    body: 'Please review the files panel change.',
    state: 'refused',
    reason: 'Too many messages to agent:reviewer this hour. Wait for the hour to pass or raise agent-mail.rateLimit.',
    createdAt: at + 20 * minute,
    deliveredAt: null,
  }),
  mail({
    id: 'm2',
    from: { id: 'agent:coder', kind: 'agent' },
    to: 'agent:planner',
    body: 'Done: the minimap lands behind a setting.',
    replyTo: 'm1',
    depth: 1,
    state: 'read',
    createdAt: at + 10 * minute,
    readAt: at + 11 * minute,
  }),
  mail({ id: 'm1', body: 'Add a minimap beside the scrollbar.', state: 'answered', readAt: at + 2 * minute, answeredAt: at + 10 * minute, answerId: 'm2' }),
]

const read = (rows: ReadonlyArray<Mail>) => [{ operation: 'agents.read', reply: { ok: true as const, output: rows } }]

export default defineScenes({
  plugin: 'agent-mail',
  scenes: [
    { id: 'agent-mail-empty', label: 'No agent has sent a message yet', state: 'empty', viewport: 'desktop', fixtures: read([]) },
    { id: 'agent-mail-loading', label: 'The messages are still being read', state: 'loading', viewport: 'desktop', fixtures: [] },
    {
      id: 'agent-mail-error',
      label: 'The messages could not be read',
      state: 'error',
      viewport: 'desktop',
      fixtures: [{ operation: 'agents.read', reply: { ok: false, error: 'MailFailure: the mail store is not open' } }],
    },
    {
      id: 'agent-mail-populated',
      label: 'Two agents’ mail exchange: an answered mail, its read answer and a refused one',
      state: 'populated',
      viewport: 'desktop',
      fixtures: read(conversation),
    },
    { id: 'agent-mail-phone', label: 'The same mail exchange on a phone', state: 'phone', viewport: 'phone', fixtures: read(conversation) },
  ],
})
