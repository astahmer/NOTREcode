import { contribute } from '@notrecode/kernel/contribution'
import { CurrentInvocation } from '@notrecode/kernel/invocation'
import { defineOperation } from '@notrecode/kernel/operation'
import { definePlugin } from '@notrecode/kernel/plugin'
import { Effect, Schema } from 'effect'

const threadsAccess = defineOperation({
  id: 'threads.access',
  kind: 'query',
  description: 'Says what the caller may do on a thread. Read-only.',
  input: Schema.Struct({ thread: Schema.String }),
  output: Schema.Struct({ enforced: Schema.Boolean, rights: Schema.Array(Schema.String) }),
})

/** A members plugin of one rule: `reader` may only read. */
export const readersPlugin = definePlugin({
  id: 'readers',
  version: '1',
  operations: [threadsAccess],
  setup: Effect.succeed([
    contribute(threadsAccess).impl({
      name: 'one-reader',
      run: () => Effect.map(CurrentInvocation, ({ participant }) => ({ enforced: true, rights: participant.id === 'reader' ? ['read'] : ['read', 'queue'] })),
    }),
  ]),
})
