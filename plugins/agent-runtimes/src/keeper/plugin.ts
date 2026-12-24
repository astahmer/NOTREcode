import { contribute } from '@notrecode/kernel/contribution'
import { definePlugin } from '@notrecode/kernel/plugin'
import { agentExternalHandover } from '@notrecode/runtime-contracts/run-handover'
import { Effect } from 'effect'
import { KeeperTurns } from './turns.ts'

/** The one operation every runtime of this package shares, since their keeper turns share one registry per process. */
export const keeperPlugin = () =>
  definePlugin({
    id: 'agent-runtimes-keeper',
    version: '0.1.0',
    operations: [agentExternalHandover],
    setup: Effect.succeed([
      contribute(agentExternalHandover).impl({
        name: 'keeper',
        run: input =>
          Effect.sync(() => {
            if (input.takeBack === true) {
              KeeperTurns.takeBack({ runIds: input.runIds })
              return { runIds: [] }
            }

            return { runIds: [...KeeperTurns.handOver({ warmOnly: input.warmOnly === true })] }
          }),
      }),
    ]),
  })
