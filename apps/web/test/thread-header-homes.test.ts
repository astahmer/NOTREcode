import { assert, describe, it } from '@effect/vitest'
import * as AgentPlan from '@notrecode/agent-plan/ui-metadata'
import * as AiAccounts from '@notrecode/ai-accounts/ui-metadata'
import * as Processes from '@notrecode/processes/ui-metadata'
import { slotCatalog } from '@notrecode/runtime-contracts/slot-catalog'
import { slotWhenHolds } from '@notrecode/runtime-contracts/slot-when'
import * as Workspace from '@notrecode/workspace/ui-metadata'

/**
 * One home per fact (owner round 44, "too many buttons"): the context column owns where the thread works, what it has to
 * land and the plan step, so the header and the composer's dock show them only where the column does not. The header's
 * slot items and the dock's read the column's place (`context`) as a slot param and say with `when` where they draw.
 */

const drawsAt = (item: { readonly when?: Parameters<typeof slotWhenHolds>[0]['when'] }, context: string) =>
  slotWhenHolds({ when: item.when, params: { threadId: 't1', context } })

describe('thread header: one home per fact', () => {
  it('keeps one compact Land in the bar only while the column cannot show its Changes card', () => {
    assert.isFalse(drawsAt(Workspace.workspaceChip, 'column'), 'the Changes card has Land')
    assert.isTrue(drawsAt(Workspace.workspaceChip, 'folded'), 'a folded column leaves Land one click away in the bar')
    assert.isTrue(drawsAt(Workspace.workspaceChip, 'strip'), 'a narrow pane keeps Land in the bar')
  })

  it('drops the plan line above the composer while the Plan card is on screen', () => {
    assert.isFalse(drawsAt(AgentPlan.planStepChip, 'column'))
    assert.isTrue(drawsAt(AgentPlan.planStepChip, 'folded'))
    assert.isTrue(drawsAt(AgentPlan.planStepChip, 'strip'))
    // Where the line shows (a narrow pane, a phone), the strip leaves the step to it rather than naming it twice.
    assert.isFalse(AgentPlan.planCard.strip)
  })

  it('leaves the meter line to the meter: nothing names the workspace under the composer', () => {
    const items: ReadonlyArray<{ readonly _tag: string; readonly slot?: string }> = Object.values(Workspace)
    assert.deepStrictEqual(
      items.filter(item => item._tag === 'SlotItem' && item.slot === 'thread.composer.meter'),
      [],
    )
  })

  it('folds the ports into the ⋯ and orders the bar presence, model, diff, Land, Share', () => {
    assert.strictEqual(Processes.portsChip.placement, 'menu')
    assert.deepStrictEqual(AiAccounts.routeChip.after, ['presence.watching'])
    assert.deepStrictEqual(AiAccounts.routeChip.before, ['reviews.diff-stat', 'invites.share'])
    assert.deepStrictEqual(Workspace.workspaceChip.before, ['invites.share'])
  })

  it('catalogues the column place as a param of the header and the dock', () => {
    for (const name of ['thread.header.actions', 'thread.header.lead', 'thread.composer.dock'])
      assert.include(slotCatalog.find(entry => entry.name === name)?.params ?? [], 'context', name)
  })
})
