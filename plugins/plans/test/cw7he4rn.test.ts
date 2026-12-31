import * as NodeServices from '@effect/platform-node/NodeServices'
import { assert, it } from '@effect/vitest'
import { contribute } from '@notrecode/kernel/contribution'
import { Kernel } from '@notrecode/kernel/kernel-service'
import { defineOperation } from '@notrecode/kernel/operation'
import { definePlugin } from '@notrecode/kernel/plugin'
import { runsGet, runsRetry } from '@notrecode/runs'
import { threadsCreate } from '@notrecode/threads/contracts'
import { Effect, FileSystem, Ref, Schema } from 'effect'
import { plansStart } from '../src/index.ts'
import { session } from './harness.ts'

const ship = defineOperation({
  id: 'fixture.ship',
  kind: 'mutation',
  description: 'Ships before losing the response.',
  input: Schema.Struct({}),
  output: Schema.Struct({}),
})

it.effect(
  'the named event wait reports a cut-off action after recovery without repeating it',
  () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem
      const calls = yield* Ref.make(0)
      const shipping = definePlugin({
        id: 'fixture-shipping',
        version: '0.0.0',
        operations: [ship],
        setup: Effect.succeed([
          contribute(ship).impl({
            name: 'ship',
            run: () =>
              Effect.andThen(
                Ref.update(calls, count => count + 1),
                Effect.die('lost the shipping response'),
              ),
          }),
        ]),
      })
      yield* session({
        home: yield* fs.makeTempDirectoryScoped(),
        plugins: [shipping],
        use: Effect.gen(function* () {
          const kernel = yield* Kernel
          const thread = yield* kernel.invoke(threadsCreate, { title: 'Ship and await delivery' })
          const started = yield* kernel.invoke(plansStart, {
            threadId: thread.id,
            plan: {
              title: 'Ship and await delivery',
              steps: [{ key: 'ship', run: [{ _tag: 'Invoke', operation: ship.id, input: {} }], condition: { _tag: 'Event', name: 'delivered' } }],
            },
          })
          assert.strictEqual(started.state, 'failed')
          const run = { runId: started.runId }
          yield* kernel.invoke(runsRetry, run)
          const { pendingWait } = yield* kernel.invoke(runsGet, run)
          assert.strictEqual(yield* Ref.get(calls), 1)
          assert.strictEqual(pendingWait?.event, 'delivered')
          assert.match(pendingWait?.reason?.detail ?? '', /cut off|interrupted|result was lost/i)
        }),
      })
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  // The scratch runtime boots the built-ins and migrates SQLite before replaying the run.
  20_000,
)
