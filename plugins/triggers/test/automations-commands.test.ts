import { assert, describe, it } from '@effect/vitest'
import { UiContribution } from '@notrecode/runtime-contracts/ui-contribution'
import { Schema } from 'effect'
import { cancelTriggerCommand, remindCommand, runTriggerCommand } from '../src/ui-metadata.ts'

/**
 * A thread's automations live in one place, the folded line above the composer (owner 2026-12-17: "never two systems
 * instead of one"): the context column has no Automations card. Run now and Cancel stay page commands any surface can run.
 */

describe('the thread automations page commands', () => {
  it('decode as UI contributions and run triggers.runNow and triggers.disable', () => {
    for (const entry of [runTriggerCommand, cancelTriggerCommand, remindCommand]) {
      assert.isTrue(Schema.is(UiContribution)(entry), entry._tag)
    }
    assert.deepStrictEqual(
      [runTriggerCommand.run, cancelTriggerCommand.run],
      [
        { _tag: 'Operation', operation: 'triggers.runNow', input: { id: '{input.triggerId}', summary: 'run now from the thread' } },
        { _tag: 'Operation', operation: 'triggers.disable', input: { id: '{input.triggerId}' } },
      ],
    )
  })
})
