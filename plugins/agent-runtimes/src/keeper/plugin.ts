import { contribute } from '@notrecode/kernel/contribution'
import { defineOperation } from '@notrecode/kernel/operation'
import { definePlugin } from '@notrecode/kernel/plugin'
import { Effect, Schema } from 'effect'
import { KeeperTurns } from './turns.ts'

/**
 * Internal: a `notre serve` that handed its port to a successor calls it before it drains. Every external CLI turn this
 * process follows through a keeper is marked handed over, so its scope detaches instead of stopping the CLI, and the
 * draining server stops waiting for those runs: the successor re-attaches to their keepers once this process is gone.
 */
const agentExternalHandover = defineOperation({
  id: 'agent.external.handover',
  kind: 'mutation',
  description:
    'Internal: hands every external CLI turn this server follows through a keeper over to the next server, which re-attaches to their keepers; the CLIs keep running. Answers the runs handed over. Runs only when a draining `notre serve` hands over.',
  input: Schema.Struct({
    warmOnly: Schema.optionalKey(Schema.Boolean).annotate({
      description: 'Mark only warm session turns: a plain stop leaves them working under their keepers, while a turn’s own keeper still stops its CLI.',
    }),
  }),
  output: Schema.Struct({ runIds: Schema.Array(Schema.String) }),
})

/** The one operation every runtime of this package shares, since their keeper turns share one registry per process. */
export const keeperPlugin = () =>
  definePlugin({
    id: 'agent-runtimes-keeper',
    version: '0.1.0',
    operations: [agentExternalHandover],
    setup: Effect.succeed([
      contribute(agentExternalHandover).impl({
        name: 'keeper',
        run: input => Effect.sync(() => ({ runIds: [...KeeperTurns.handOver({ warmOnly: input.warmOnly === true })] })),
      }),
    ]),
  })
