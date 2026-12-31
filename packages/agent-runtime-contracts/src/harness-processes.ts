import { defineOperation } from '@notrecode/kernel/operation'
import { Schema } from 'effect'

/**
 * Every agent CLI an agent runtime is running on this machine, with the thread it runs for: what lets the host
 * dashboard attribute a `claude` or `codex` process to its thread. Each runtime adds its own; the consumer that reads
 * them (host-monitor) supplies the empty base. Internal composition seam, never exposed as a tool.
 */
export const harnessProcesses = defineOperation({
  id: 'harness.processes',
  kind: 'query',
  description:
    'The agent CLIs each agent runtime is running on this machine: process id, agent, thread and run. Internal composition seam, never exposed as a tool.',
  input: Schema.Struct({}),
  output: Schema.Array(Schema.Struct({ pid: Schema.Int, agent: Schema.String, thread: Schema.String, runId: Schema.String })),
})
