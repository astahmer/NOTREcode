import * as NodeServices from '@effect/platform-node/NodeServices'
import { assert, describe, it } from '@effect/vitest'
import { CallerGrant, CurrentInvocation } from '@notrecode/kernel/invocation'
import { Effect } from 'effect'
import { accountsGuardHook, accountsGuardHookRevoke, accountsGuardHookTrust } from '../src/panel-contracts.ts'
import { accountsAdd } from '../src/contracts.ts'
import { accountsKernel } from './harness.ts'

const agent = { participant: { id: 'agent-1', kind: 'agent' as const }, scope: {}, correlationId: 't1' }

describe('accounts.guardHook', () => {
  it.effect('only a person changes which hooks a Codex home trusts; with no Codex runtime the status says how to get one', () =>
    Effect.gen(function* () {
      const { kernel } = yield* accountsKernel()
      yield* kernel.invoke(accountsAdd, { id: 'work', kind: 'codex' })
      yield* kernel.invoke(accountsAdd, { id: 'claude-work', kind: 'claude' })

      const trust = yield* Effect.flip(kernel.invoke(accountsGuardHookTrust, { account: 'work' }).pipe(Effect.provideService(CurrentInvocation, agent)))
      assert.strictEqual(trust._tag, 'OperationDenied')
      const revoke = yield* Effect.flip(
        kernel
          .invoke(accountsGuardHookRevoke, { account: 'work', confirm: true })
          .pipe(Effect.provideService(CallerGrant, new Set(['accounts.guardHook.trust']))),
      )
      assert.strictEqual(revoke._tag, 'OperationDenied')

      const status = yield* kernel.invoke(accountsGuardHook, { account: 'work' })
      assert.strictEqual(status.state, 'unavailable')
      assert.match(status.hint ?? '', /notre plugins enable agent-runtimes/)

      const granted = yield* kernel
        .invoke(accountsGuardHookTrust, { account: 'work' })
        .pipe(Effect.provideService(CallerGrant, new Set(['accounts.guardHook.trust'])))
      assert.strictEqual(granted.state, 'unavailable')

      const notCodex = yield* Effect.flip(kernel.invoke(accountsGuardHook, { account: 'claude-work' }))
      assert.strictEqual(notCodex._tag, 'InvalidAccount')
    }).pipe(Effect.provide(NodeServices.layer)),
  )
})
