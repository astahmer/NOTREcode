import { assert, describe, it } from '@effect/vitest'
import { withInvocation } from '@notrecode/kernel/invocation'
import { definePlugin } from '@notrecode/kernel/plugin'
import { agent, human } from '@notrecode/kernel-test/invocation'
import { personOnlyPlugin } from '@notrecode/runtime-contracts/person-only'
import { Effect, Exit, Schema } from 'effect'
import { approvalDigest } from '../src/approval-digest.ts'
import { awaitApproval, runKind } from '../src/authoring.ts'
import { runsApprove, runsGet, runsReject, runsStart } from '../src/index.ts'
import { WaitRequests } from '../src/wait-requests.ts'
import { platform, restart, scratch } from './fixtures.ts'

/**
 * Multiplayer M6 (plans/work/multiplayer.md §9, council round 2): an approval binds to the exact request the person
 * read. The wait records the tool, the agent and the working directory with a digest of tool, arguments and directory;
 * an approve carrying the digest of another request is refused and changes nothing.
 */

const RequestInput = Schema.Struct({ tool: Schema.String, args: Schema.Json, cwd: Schema.NullOr(Schema.String) })

const requestPlugin = definePlugin({
  id: 'fixture-request',
  version: '1.0.0',
  setup: Effect.succeed([
    ...runKind({
      kind: 'fixture.request',
      description: 'Parks on one approval bound to a tool call request.',
      input: RequestInput,
      output: Schema.Struct({ by: Schema.String }),
      run: input =>
        awaitApproval(`the agent wants to run ${input.tool}`, {
          key: 'call',
          request: { tool: input.tool, input: input.args, cwd: input.cwd, agent: 'builder', account: 'claude-max' },
        }),
    }),
  ]),
})

const shown = { tool: 'shell.run', input: { command: 'rm -rf build' }, cwd: '/work/app' }

describe('an approval binds to the request it was asked for', () => {
  it('the digest changes with the tool, the arguments or the directory, never with key order', () => {
    const base = approvalDigest(shown)
    assert.strictEqual(approvalDigest({ ...shown, input: { command: 'rm -rf build' } }), base)
    assert.notStrictEqual(approvalDigest({ ...shown, tool: 'fs.delete' }), base)
    assert.notStrictEqual(approvalDigest({ ...shown, input: { command: 'rm -rf /' } }), base)
    assert.notStrictEqual(approvalDigest({ ...shown, cwd: '/' }), base)
    const alike = [{ input: { command: 'rm -rf dist' } }]
    assert.notStrictEqual(approvalDigest({ ...shown, alike }), base, 'the other calls the answer decides are part of the request')
    assert.notStrictEqual(approvalDigest({ ...shown, alike }), approvalDigest({ ...shown, alike: [{ input: { command: 'rm -rf /' } }] }))
    assert.strictEqual(approvalDigest({ ...shown, alike: [] }), base)
    assert.strictEqual(approvalDigest({ tool: 't', input: { a: 1, b: 2 }, cwd: null }), approvalDigest({ tool: 't', input: { b: 2, a: 1 }, cwd: null }))
  })

  it('the wait names the file a call works on by its last name, and nothing for a call that names none', () => {
    const of = (input: Schema.Json) => WaitRequests.requestOf({ tool: 'fs.edit', input, cwd: '/work/app', agent: 'builder' }, 0).subject
    assert.strictEqual(of({ path: 'src/settings/theme.ts', old: 'a', new: 'b' }), 'theme.ts')
    assert.strictEqual(of({ file_path: '/work/app/README.md' }), 'README.md')
    assert.isUndefined(of({ command: 'rm -rf build' }))
    assert.isUndefined(of({ path: '  ' }))
  })

  it.effect('the wait shows tool, agent and directory; an approval of a changed request is refused, the shown one approves', () =>
    Effect.gen(function* () {
      const { db } = yield* scratch
      yield* restart({
        db,
        plugins: [requestPlugin, personOnlyPlugin],
        use: session =>
          Effect.gen(function* () {
            const changed = { tool: 'shell.run', args: { command: 'rm -rf /' }, cwd: '/work/app' }
            yield* session.kernel.invoke(runsStart, { kind: 'fixture.request', input: changed, runId: 'bound' })
            const parked = yield* session.kernel.invoke(runsGet, { runId: 'bound' })
            assert.strictEqual(parked.state, 'waitingApproval')
            const request = parked.pendingApproval?.request
            assert.deepStrictEqual(request, {
              tool: 'shell.run',
              agent: 'builder',
              cwd: '/work/app',
              account: 'claude-max',
              digest: approvalDigest({ tool: changed.tool, input: changed.args, cwd: changed.cwd }),
            })
            assert.notInclude(JSON.stringify(parked.pendingApproval), 'rm -rf', 'the wait never stores the arguments themselves')

            const answer = { runId: 'bound', request: request?.digest ?? '' }
            const byAgent = withInvocation(agent('agent:default'))
            for (const call of [session.kernel.invoke(runsApprove, answer), session.kernel.invoke(runsReject, answer)]) {
              const result = yield* Effect.result(call.pipe(byAgent))
              assert.isTrue(result._tag === 'Failure' && result.failure._tag === 'OperationDenied', 'a person answers the request')
              assert.include(JSON.stringify(result), 'Ask the person to')
            }
            assert.deepStrictEqual((yield* session.kernel.invoke(runsGet, { runId: 'bound' })).pendingApproval, parked.pendingApproval)

            const stale = yield* Effect.exit(
              session.kernel.invoke(runsApprove, { runId: 'bound', request: approvalDigest(shown) }).pipe(withInvocation(human('bea'))),
            )
            assert.isTrue(Exit.isFailure(stale))
            assert.include(JSON.stringify(stale), 'ApprovalChanged')
            assert.include(JSON.stringify(stale), 'changed since you read it')
            assert.strictEqual((yield* session.kernel.invoke(runsGet, { runId: 'bound' })).state, 'waitingApproval', 'a refused approval changes nothing')
            const staleReject = yield* Effect.exit(
              session.kernel.invoke(runsReject, { runId: 'bound', request: approvalDigest(shown) }).pipe(withInvocation(human('bea'))),
            )
            assert.isTrue(Exit.isFailure(staleReject))
            assert.include(JSON.stringify(staleReject), 'ApprovalChanged')
            assert.strictEqual(
              (yield* session.kernel.invoke(runsGet, { runId: 'bound' })).state,
              'waitingApproval',
              'a refused rejection changes nothing either',
            )

            const approved = yield* session.kernel.invoke(runsApprove, { runId: 'bound', request: request?.digest ?? '' }).pipe(withInvocation(human('bea')))
            assert.isTrue(approved.recorded)

            yield* session.kernel.invoke(runsStart, { kind: 'fixture.request', input: changed, runId: 'second' })
            const rejected = yield* session.kernel.invoke(runsReject, { ...answer, runId: 'second' }).pipe(withInvocation(human('bea')))
            assert.isTrue(rejected.recorded)
          }),
      })
    }).pipe(Effect.provide(platform)),
  )
})
