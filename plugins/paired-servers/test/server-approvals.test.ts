import * as NodeServices from '@effect/platform-node/NodeServices'
import { assert, describe, it } from '@effect/vitest'
import { makeKernelWithBus } from '@notrecode/events-bus/testing'
import { CallerGrant, type Invocation, withInvocation } from '@notrecode/kernel/invocation'
import { Kernel } from '@notrecode/kernel/kernel-service'
import { definePlugin } from '@notrecode/kernel/plugin'
import { temporaryDatabaseFile } from '@notrecode/kernel-test/database'
import { human } from '@notrecode/kernel-test/invocation'
import { runsPlugin } from '@notrecode/runs'
import { awaitApproval, runKind } from '@notrecode/runs/authoring'
import { runsApprove, runsGet, runsReject, runsStart } from '@notrecode/runs/contracts'
import { personOnlyPlugin } from '@notrecode/runtime-contracts/person-only'
import { SqlitePlatform } from '@notrecode/storage/platform-sqlite'
import { threadsPlugin } from '@notrecode/threads'
import { layerStaticTokens, serve } from '@notrecode/transport'
import { Effect, Layer, Schema } from 'effect'
import { pairedServersPlugin } from '../src/plugin.ts'

/**
 * An approval that waits on a paired server, answered from here: a person's own answer travels over the pairing and
 * counts there as theirs; nobody else's leaves this server. Two real servers, each with the guard of the core plugin.
 */

const token = 'paired-owner-token'
const alias = 'secret:SERVER_B'
const owner = human('owner')
const agent: Invocation = { ...owner, participant: { id: 'agent:helper', kind: 'agent', onBehalfOf: owner.participant } }
const inTheirName: Invocation = { ...owner, participant: { ...owner.participant, onBehalfOf: owner.participant } }

const asks = definePlugin({
  id: 'fixture-asks',
  version: '1.0.0',
  setup: Effect.succeed([
    ...runKind({
      kind: 'fixture.asks',
      description: 'Waits for one approval.',
      input: Schema.Struct({}),
      output: Schema.Struct({ by: Schema.String }),
      run: () => awaitApproval('deploy to production', { key: 'deploy' }),
    }),
  ]),
})

const kernelOn = (name: string, plugins: Parameters<typeof makeKernelWithBus>[0]) =>
  Effect.gen(function* () {
    const database = yield* Layer.build(SqlitePlatform.node({ filename: yield* temporaryDatabaseFile(`${name}.db`) }))
    return yield* makeKernelWithBus([threadsPlugin, runsPlugin(), personOnlyPlugin, ...plugins]).pipe(Effect.provideContext(database))
  })

/** B with a run that waits for an approval, and A paired with it: what each caller on A gets for its answer. */
const paired = Effect.gen(function* () {
  const b = yield* kernelOn('b', [asks])
  const server = yield* serve({ expose: [runsApprove.id, runsReject.id, runsGet.id] }).pipe(
    Effect.provideService(Kernel, b),
    Effect.provide(layerStaticTokens(new Map([[token, { participant: owner.participant, scope: {} }]]))),
  )
  const a = yield* kernelOn('a', [pairedServersPlugin({ servers: [{ name: 'b', url: server.url, token: alias }], resolveSecret: () => Effect.succeed(token) })])
  const waiting = yield* b.invoke(runsStart, { kind: 'fixture.asks', input: {} }).pipe(withInvocation(owner))
  assert.strictEqual(waiting.state, 'waitingApproval')
  const there = b.invoke(runsGet, { runId: waiting.runId }).pipe(withInvocation(owner))

  return { a, there, runId: `server:b/${waiting.runId}` }
})

describe('an approval that waits on a paired server', () => {
  it.live('is approved from here by the person themselves', () =>
    Effect.gen(function* () {
      const { a, there, runId } = yield* paired
      const answered = yield* a.invoke(runsApprove, { runId }).pipe(withInvocation(owner))
      assert.deepStrictEqual([answered.recorded, answered.decision?.kind, answered.decision?.by], [true, 'approve', 'owner'])
      assert.strictEqual((yield* there).state, 'completed')
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  )

  it.live('is rejected from here by the person themselves', () =>
    Effect.gen(function* () {
      const { a, there, runId } = yield* paired
      const answered = yield* a.invoke(runsReject, { runId }).pipe(withInvocation(owner))
      assert.deepStrictEqual([answered.recorded, answered.decision?.kind, answered.decision?.by], [true, 'reject', 'owner'])
      assert.strictEqual((yield* there).state, 'failed')
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  )

  it.live('stays open for an agent, for a call in the person’s name and for a guest', () =>
    Effect.gen(function* () {
      const { a, there, runId } = yield* paired
      const approve = a.invoke(runsApprove, { runId })
      const refusals = yield* Effect.all([
        Effect.flip(approve.pipe(withInvocation(agent))),
        Effect.flip(approve.pipe(withInvocation(inTheirName))),
        Effect.flip(approve.pipe(withInvocation(human('guest:1')), Effect.provideService(CallerGrant, new Set([runsApprove.id])))),
      ])
      assert.deepStrictEqual(
        refusals.map(each => (each._tag === 'OperationDenied' ? each.by : each._tag)),
        ['person-only/person-only', 'person-only/person-only', 'paired-servers'],
      )
      assert.strictEqual((yield* there).state, 'waitingApproval')
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  )
})
