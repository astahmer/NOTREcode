import { assert, describe, it } from '@effect/vitest'
import { agentExternalAccount, agentExternalAccountFailed } from '@notrecode/agent-runtime-contracts/accounts'
import { commandcodeRuntime } from '../src/index.ts'

describe('the Command Code runtime plugin', () => {
  it('declares no account seam operation another plugin owns', () => {
    const ids = (commandcodeRuntime().operations ?? []).map(operation => operation.id)
    assert.notInclude(ids, agentExternalAccount.id)
    assert.notInclude(ids, agentExternalAccountFailed.id)
  })
})
