import { defineOperation } from '@notrecode/kernel/operation'
import { Schema } from 'effect'
import { AgentLoopFailure } from './contracts.ts'

/** An agent that can still change files although a lock may be set by now: its CLI took its rights when it started. */
export const AgentWriter = Schema.Struct({
  runId: Schema.String,
  threadId: Schema.String,
  agent: Schema.String,
  kind: Schema.Literals(['turn', 'background']).annotate({
    description: '`turn`: a turn still runs, `agent.interrupt` stops it. `background`: only commands the agent left running; they end on their own.',
  }),
  startedAt: Schema.Number,
  label: Schema.NullOr(Schema.String).annotate({ description: 'What a background row waits for; null for a turn.' }),
})
export type AgentWriter = typeof AgentWriter.Type

/**
 * Who can change files now, over every thread. The loop answers nobody: its own turns ask before each call, so a lock
 * holds them at once. An agent CLI that wraps a CLI adds the ones it started without the lock.
 */
export const agentWriters = defineOperation({
  id: 'agent.writers',
  kind: 'query',
  description:
    'Internal to `agent.onlyReads`: the agents of every thread whose CLI started able to change files and has not ended. Each agent CLI integration adds its own. Not exposed. Read-only.',
  input: Schema.Struct({}),
  output: Schema.Array(AgentWriter),
  error: AgentLoopFailure,
})

export const OnlyReadsReport = Schema.Struct({
  threadId: Schema.String,
  state: Schema.Literals(['off', 'pending', 'on', 'unknown']).annotate({
    description:
      '`off`: the thread may change files. `pending`: it only reads (by its setting or its plan), and an agent started earlier can still change files. `on`: no listed agent can. `unknown`: the setting could not be read, so changes are refused.',
  }),
  by: Schema.String.annotate({ description: 'The thread whose setting decides: this one, or one it was started from.' }),
  why: Schema.Literals(['setting', 'plan']).annotate({
    description: 'What makes it only read: the setting `approvals.onlyReads`, or `plan`, the plan setting. Says nothing while `off`.',
  }),
  writers: Schema.Array(
    Schema.Struct({
      ...AgentWriter.fields,
      label: Schema.NullOr(Schema.String).annotate({
        description: 'What a background row waits for; null for a turn, and when you may not read the thread.',
      }),
      title: Schema.NullOr(Schema.String).annotate({ description: 'The thread’s title; null when you may not read it.' }),
    }),
  ),
})
export type OnlyReadsReport = typeof OnlyReadsReport.Type

export const agentOnlyReads = defineOperation({
  id: 'agent.onlyReads',
  kind: 'query',
  exposure: ['default'],
  description:
    'Whether a thread only reads (`approvals.onlyReads`, or its plan setting), and which agents, in it or in the threads it started, began earlier and can still change files. A command an agent left running is listed only while its Claude Code session reports it; others may still write unseen. Stops nothing: only a person stops them, on the page. Read-only.',
  input: Schema.Struct({ threadId: Schema.String.annotate({ description: 'Thread id to ask about.' }) }),
  output: OnlyReadsReport,
  error: AgentLoopFailure,
})

/** What `notre ops` lists: `agent.writers` is a seam between plugins, not a command. */
export const operations = [agentOnlyReads] as const
