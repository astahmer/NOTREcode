import { assert, describe, it } from '@effect/vitest'
import * as NodeServices from '@effect/platform-node/NodeServices'
import { withInvocation } from '@notrecode/kernel/invocation'
import { makeKernel } from '@notrecode/kernel/kernel'
import { definePlugin } from '@notrecode/kernel/plugin'
import { awaitApproval, runKind, runsPlugin, runsStart } from '@notrecode/runs'
import { SqlitePlatform } from '@notrecode/storage/platform-sqlite'
import { human } from '@notrecode/kernel-test/invocation'
import { Effect, Layer, Schema } from 'effect'
import { blockingReason } from '../src/shared-server/projects.ts'
import { scratch } from '@notrecode/cli-testing/scratch'

/** The project a call acts on: what the daemon's token and the CLI's local invocation carry. */
const inProject = (project: string) => withInvocation(human('local', { scope: { project }, correlationId: `test:${project}` }))

/** A run kind that parks on an approval: the state an idle project must stay loaded for. */
const approvalKind = definePlugin({
  id: 'test-approval',
  version: '0.0.0',
  setup: Effect.succeed([
    ...runKind({
      kind: 'test.approval',
      description: 'Parks on an approval, so its run waits in waitingApproval.',
      input: Schema.Struct({}),
      output: Schema.Struct({}),
      run: () => Effect.as(awaitApproval('test approval'), {}),
    }),
  ]),
})

describe('shared server idle unload', () => {
  it.live(
    "another project's approval wait does not keep this project loaded",
    () =>
      Effect.gen(function* () {
        const dirs = yield* scratch
        const context = yield* Layer.build(SqlitePlatform.node({ filename: dirs.file('runs.sqlite') }))
        // One project runtime's kernel, reading the home journal every project runtime shares.
        const kernel = yield* makeKernel([runsPlugin(), approvalKind]).pipe(Effect.provideContext(context))
        const parked = yield* kernel.invoke(runsStart, { kind: 'test.approval', input: {} }).pipe(inProject('/pb'))
        assert.strictEqual(parked.state, 'waitingApproval')

        assert.isUndefined(yield* blockingReason({ kernel, project: '/pa' }), 'the waiting run of /pb is not /pa work')
        assert.strictEqual(yield* blockingReason({ kernel, project: '/pb' }), 'a run waits for a permission request')
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
    // Boots a kernel and migrates the runs schema on a scratch journal.
    20_000,
  )
})
