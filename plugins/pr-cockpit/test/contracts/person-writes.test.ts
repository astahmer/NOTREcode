import '../support/no-network.ts'
import { expect, it } from '@effect/vitest'
import { contribute } from '@notrecode/kernel/contribution'
import { withInvocation } from '@notrecode/kernel/invocation'
import { makeKernel } from '@notrecode/kernel/kernel'
import { definePlugin } from '@notrecode/kernel/plugin'
import { personOnlyPlugin } from '@notrecode/runtime-contracts/person-only'
import { Effect } from 'effect'
import { prCockpitOperations } from '../../src/contracts/pr-cockpit-operations.ts'
import { prCockpitPullRequestsRunAction as action } from '../../src/contracts/pull-request-action-contract.ts'
import { PullRequestAction } from '../../src/domain/pull-request-action.ts'
import { makeInMemoryForgeStrategy } from '../support/in-memory-forge-strategy.ts'
import { makePullRequestDetail, makePullRequestTarget } from '../support/pull-request-fixtures.ts'
import { makeThreadLinksTestServer } from '../support/thread-links-test-server.ts'

it.effect('writes to GitHub need a person acting for themselves', () =>
  Effect.gen(function* () {
    const headSha = 'f3c2a1b0d9e8f7a6b5c4d3e2f1a0b9c8d7e6f5a4'
    const detail = makePullRequestDetail({ number: 7, title: 'Update docs', headSha, updatedAt: '2026-12-13T10:00:00Z' })
    const forge = makeInMemoryForgeStrategy({ viewer: 'viewer', forgeName: 'GitHub', details: [detail], pullRequests: [] })
    const server = yield* makeThreadLinksTestServer({ threads: [], origins: {}, forges: [forge] })
    const owner = definePlugin({
      id: 'pr-cockpit',
      version: '1.0.0',
      operations: [action],
      setup: Effect.succeed([contribute(action).impl({ name: 'pr-cockpit', run: input => server.actions.run(input) })]),
    })
    const kernel = yield* makeKernel([personOnlyPlugin, owner])
    const input = { pullRequest: makePullRequestTarget(7), action: PullRequestAction.cases.merge.make({ method: 'squash', expectedHeadSha: headSha }) }
    const call = kernel.invoke(action, input)
    const web = { scope: {}, correlationId: 'merge', channel: 'web' } as const
    for (const kind of ['agent', 'automation', 'mcp', 'service'] as const) {
      const refusal = yield* Effect.flip(call.pipe(withInvocation({ ...web, participant: { id: 'caller', kind } })))
      expect(refusal._tag).toBe('OperationDenied')
      expect(forge.detailReads()).toEqual([])
      expect(forge.actionRuns()).toEqual([])
    }
    const result = yield* call.pipe(withInvocation({ ...web, participant: { id: 'viewer', kind: 'human' } }))
    expect(result._tag).toBe('Done')
    expect(forge.actionRuns()).toEqual([input])
  }),
)

it('requires a person for every mutation except local thread links, thread creation and cache invalidation', () => {
  const local = new Set([
    'prCockpit.threads.linkPullRequest',
    'prCockpit.threads.unlinkPullRequest',
    'prCockpit.pullRequests.startThread',
    'prCockpit.pullRequests.invalidate',
  ])
  for (const operation of prCockpitOperations) {
    if (operation.kind === 'mutation' && !local.has(operation.id)) expect(operation.personOnly, operation.id).toBeTruthy()
  }
})
