import { assert, describe, it } from '@effect/vitest'
import { Result, Schema } from 'effect'
import { PageCommands } from '../src/page-commands.ts'
import { UiContribution } from '../src/ui-contribution.ts'

const decode = Schema.decodeUnknownResult(UiContribution)

const command = (fields: {
  readonly when?: string
  readonly aliases?: ReadonlyArray<string>
  readonly run?: { readonly _tag: string; readonly operation: string; readonly input: Readonly<Record<string, string>> }
}) => ({
  _tag: 'PageCommand',
  plugin: 'agent-loop',
  id: 'page.agentloop.interrupt',
  title: 'Interrupt the turn',
  description: "Stops the focused thread's running turn.",
  input: PageCommands.input(Schema.Struct({})),
  authority: 'human',
  run: { _tag: 'Operation', operation: 'agent.interrupt', input: { runId: '{run.id}' } },
  ...fields,
})

describe('PageCommand run facts', () => {
  it('fills {run.*} only for a command that says which run state it answers', () => {
    assert.isTrue(Result.isSuccess(decode(command({ when: 'running', aliases: ['page.run.interrupt'] }))))
    assert.isTrue(Result.isFailure(decode(command({}))))
  })

  it('refuses a fact its run state does not hold: a running turn has no approval', () => {
    const approving = { _tag: 'Operation', operation: 'runs.approve', input: { runId: '{run.id}', approval: '{run.approval}' } }
    assert.isTrue(Result.isSuccess(decode(command({ when: 'approval', run: approving }))))
    assert.isTrue(Result.isFailure(decode(command({ when: 'running', run: approving }))))
  })

  it('keeps an old id only in the page id shape', () => {
    assert.isTrue(Result.isFailure(decode(command({ when: 'running', aliases: ['run.interrupt'] }))))
  })
})
