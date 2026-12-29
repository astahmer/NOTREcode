import * as NodeServices from '@effect/platform-node/NodeServices'
import { assert, it } from '@effect/vitest'
import { contribute } from '@notrecode/kernel/contribution'
import { definePlugin } from '@notrecode/kernel/plugin'
import { toolsExposed } from '@notrecode/runtime-contracts/exposure'
import { makeKernel } from '@notrecode/kernel/kernel'
import { withInvocation } from '@notrecode/kernel/invocation'
import { personOnlyPlugin } from '@notrecode/runtime-contracts/person-only'
import { SqlitePlatform } from '@notrecode/storage/platform-sqlite'
import { Effect, FileSystem, Path } from 'effect'
import { sharedInvite, sharedJoin, sharedDisconnect, sharedShare, sharedConnect } from '../src/contracts.ts'
import { sharedWorkPlugin } from '../src/plugin.ts'

it.effect('every public channel gets the seven shared work tools without Invite or Join', () =>
  Effect.gen(function* () {
    const base = definePlugin({
      id: 'shared-work-exposure-base',
      version: '1.0.0',
      operations: [toolsExposed],
      setup: Effect.succeed([contribute(toolsExposed).impl({ name: 'base', strength: 'default', run: () => Effect.succeed([]) })]),
    })
    const kernel = yield* makeKernel([base, sharedWorkPlugin()])
    const entries = yield* kernel.invoke(toolsExposed, {})
    const publicIds = entries.flatMap(entry => (entry._tag === 'Tool' ? [entry.operation] : []))
    assert.deepStrictEqual(publicIds.sort(), [
      'sharedWork.connect',
      'sharedWork.disconnect',
      'sharedWork.handIn',
      'sharedWork.list',
      'sharedWork.preview',
      'sharedWork.share',
      'sharedWork.take',
    ])
  }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
)

it.effect('an agent cannot connect, disconnect, share or invite', () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem
    const path = yield* Path.Path
    const filename = path.join(yield* fs.makeTempDirectoryScoped(), 'work.db')
    yield* Effect.gen(function* () {
      const kernel = yield* makeKernel([personOnlyPlugin, sharedWorkPlugin()])
      const target = { workspace: 'invented', address: 'https://work.example' }
      const calls: ReadonlyArray<Effect.Effect<unknown, unknown>> = [
        kernel.invoke(sharedInvite, { name: 'sam' }),
        kernel.invoke(sharedJoin, {}),
        kernel.invoke(sharedDisconnect, {}),
        kernel.invoke(sharedConnect, { ...target, alias: 'secret:TEST' }),
        kernel.invoke(sharedShare, { ...target, version: 0, epoch: 'one', publicItems: [{ id: 'aaaa0001', title: 'One', text: 'Two' }] }),
      ]
      for (const call of calls) {
        const exit = yield* Effect.exit(call.pipe(withInvocation({ participant: { kind: 'agent', id: 'agent:test' }, scope: {}, correlationId: 'test' })))
        assert.include(JSON.stringify(exit), 'only a person may')
      }
    }).pipe(Effect.provide(SqlitePlatform.node({ filename })))
  }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
)
