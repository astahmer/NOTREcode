import { assert, describe, it } from '@effect/vitest'
import { Effect, Schema } from 'effect'
import { AiAccountsOptions } from '../src/options.ts'
import { usageHiddenCommand } from '../src/ui-metadata.ts'

describe('the accounts hidden in the usage popover', () => {
  it.effect('the setting accepts a list of account ids and refuses a bare string', () =>
    Effect.gen(function* () {
      const decoded = yield* Schema.decodeUnknownEffect(AiAccountsOptions)({ usageHidden: ['claude-work'] })
      assert.deepStrictEqual(decoded.usageHidden, ['claude-work'])
      const refused = yield* Effect.flip(Schema.decodeUnknownEffect(AiAccountsOptions)({ usageHidden: 'claude-work' }))
      assert.isDefined(refused)
    }),
  )

  it('the Undo command writes the setting from its own accounts input', () => {
    assert.strictEqual(usageHiddenCommand._tag, 'PageCommand')
    assert.strictEqual(usageHiddenCommand.id, 'page.aiaccounts.usagehidden')
    assert.strictEqual(usageHiddenCommand.run._tag, 'Operation')
    assert.strictEqual(usageHiddenCommand.run.operation, 'config.set')
    assert.deepStrictEqual(usageHiddenCommand.run.input, { key: 'ai-accounts.usageHidden', value: '{input.accounts}' })
    assert.include(JSON.stringify(usageHiddenCommand.input), '"accounts"')
  })
})
