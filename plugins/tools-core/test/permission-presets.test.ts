import { assert, describe, it } from '@effect/vitest'
import { withInvocation } from '@notrecode/kernel/invocation'
import type { ScreenRow, ScreenSpec } from '@notrecode/cli-plugin/tui'
import { Effect } from 'effect'
import { approvalsGetMode, approvalsListPresets, approvalsSetPreset } from '../src/contracts.ts'
import presetScreen from '../src/tui/permissions.ts'
import { agentIn, alice, workspace } from './harness.ts'

const listed = {
  presets: [
    {
      id: 'read-only',
      label: 'Read Only',
      description: 'Read files in the workspace; edits and commands ask for approval.',
      mode: 'ask',
      sandboxMode: 'read-only',
      approvalPolicy: 'untrusted',
    },
    {
      id: 'auto',
      label: 'Auto',
      description: 'Edit files in the workspace and run commands; approval is required for commands and anything outside the workspace.',
      mode: 'auto-edit',
      sandboxMode: 'workspace-write',
      approvalPolicy: 'on-request',
    },
    {
      id: 'full-access',
      label: 'Full Access',
      description: 'Use with caution: edit files outside the workspace and use the network without asking.',
      mode: 'full-access',
      sandboxMode: 'danger-full-access',
      approvalPolicy: 'never',
    },
  ],
  active: 'auto',
  mode: 'auto-edit',
  source: 'thread',
  scope: { thread: 't1' },
}

describe('permission presets', () => {
  it.live('lists the three Codex presets as data with both axes and the approval mode each maps to', () =>
    Effect.gen(function* () {
      const { kernel } = yield* workspace({ approvals: {} })
      const answer = yield* kernel.invoke(approvalsListPresets, { thread: 't1' })
      assert.deepStrictEqual(
        answer.presets.map(preset => [preset.id, preset.label, preset.mode, preset.sandboxMode, preset.approvalPolicy]),
        [
          ['read-only', 'Read Only', 'ask', 'read-only', 'untrusted'],
          ['auto', 'Auto', 'auto-edit', 'workspace-write', 'on-request'],
          ['full-access', 'Full Access', 'full-access', 'danger-full-access', 'never'],
        ],
      )
      assert.strictEqual(answer.active, 'read-only', 'the default ask mode is Read Only')
      assert.strictEqual(answer.mode, 'ask')
      assert.strictEqual(answer.source, 'default')
      assert.deepStrictEqual(answer.scope, { thread: 't1' })

      const custom = yield* workspace({
        approvals: {
          defaultMode: 'auto-review',
          presets: [
            {
              id: 'reviewed',
              label: 'Reviewed',
              description: 'A judge reviews each parked call.',
              mode: 'auto-review',
              sandboxMode: 'workspace-write',
              approvalPolicy: 'on-request',
            },
          ],
        },
      })
      const customAnswer = yield* custom.kernel.invoke(approvalsListPresets, {})
      assert.deepStrictEqual(
        customAnswer.presets.map(preset => preset.id),
        ['reviewed'],
      )
      assert.strictEqual(customAnswer.active, 'reviewed')
      assert.strictEqual(customAnswer.mode, 'auto-review')
    }),
  )

  it.live('a person switches a thread or project to a preset, an agent cannot, and an unknown preset is refused', () =>
    Effect.gen(function* () {
      const { kernel } = yield* workspace({ approvals: { projects: { web: 'ask' } } })
      const changed = yield* kernel.invoke(approvalsSetPreset, { preset: 'auto', thread: 't1' }).pipe(withInvocation(alice))
      assert.deepStrictEqual(changed, { preset: 'auto', mode: 'auto-edit', scope: { thread: 't1' } })
      assert.deepStrictEqual(yield* kernel.invoke(approvalsGetMode, { thread: 't1' }), { mode: 'auto-edit', source: 'thread' })
      const after = yield* kernel.invoke(approvalsListPresets, { thread: 't1' })
      assert.strictEqual(after.active, 'auto')
      assert.strictEqual(after.mode, 'auto-edit')
      assert.strictEqual(after.source, 'thread')

      // A project can be switched too, and agents in it follow the project's mode.
      yield* kernel.invoke(approvalsSetPreset, { preset: 'full-access', project: 'web' }).pipe(withInvocation(alice))
      assert.deepStrictEqual(yield* kernel.invoke(approvalsGetMode, { thread: 't2', project: 'web' }).pipe(withInvocation(agentIn('t2', 'web'))), {
        mode: 'full-access',
        source: 'project',
      })

      // Only a person may switch: an agent is refused before anything changes.
      const refused = yield* Effect.flip(kernel.invoke(approvalsSetPreset, { preset: 'full-access', thread: 't1' }).pipe(withInvocation(agentIn('t1'))))
      assert.isTrue(refused._tag === 'OperationDenied' && refused.reason.includes('only a person may'))
      assert.strictEqual((yield* kernel.invoke(approvalsGetMode, { thread: 't1' })).mode, 'auto-edit')

      const unknown = yield* Effect.flip(kernel.invoke(approvalsSetPreset, { preset: 'nope', thread: 't1' }).pipe(withInvocation(alice)))
      assert.strictEqual(unknown._tag, 'ApprovalPresetNotFound')
      assert.include(unknown.hint, 'read-only, auto, full-access')

      const noScope = yield* Effect.flip(kernel.invoke(approvalsSetPreset, { preset: 'auto' }).pipe(withInvocation(alice)))
      assert.strictEqual(noScope._tag, 'ApprovalModeNotSaved')
      assert.include(noScope.message, 'no thread or project')
    }),
  )

  it('the TUI permissions screen lists the presets, marks the active one and applies a picked one to the thread', () => {
    assert.strictEqual(presetScreen.id, 'permissions')
    assert.strictEqual(presetScreen.slash, 'approvals')
    assert.strictEqual(presetScreen.load.operation, 'approvals.listPresets')
    assert.deepStrictEqual(presetScreen.load.input({ thread: 't1', query: '' }), { thread: 't1' })
    assert.deepStrictEqual(presetScreen.load.input({ thread: null, query: '' }), {})

    const rows = presetScreen.rows(listed)
    assert.deepStrictEqual(
      rows.map((row: ScreenRow) => [row.key, row.label]),
      [
        ['read-only', '○ Read Only'],
        ['auto', '● Auto'],
        ['full-access', '○ Full Access'],
      ],
    )
    assert.include(rows[1]?.detail ?? '', 'sandbox workspace-write · approval on-request · mode auto-edit')

    const apply = presetScreen.actions.find((action: ScreenSpec['actions'][number]) => action.key === 'return')
    assert.isDefined(apply)
    assert.strictEqual(apply?.operation, 'approvals.setPreset')
    assert.isTrue(apply?.human, 'applying a preset is a person’s decision')
    assert.isFalse(apply?.confirm)
    assert.deepStrictEqual(apply?.input(rows[1]!), { preset: 'auto', thread: 't1' }, 'the picked thread is what the switch acts on')

    const noThread = presetScreen.rows({ ...listed, scope: {} })
    assert.throws(() => apply?.input(noThread[1]!), /open a thread first/u)
  })
})
