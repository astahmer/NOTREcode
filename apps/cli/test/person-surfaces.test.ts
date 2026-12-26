import * as NodeSocket from '@effect/platform-node/NodeSocket'
import { assert, describe, it } from '@effect/vitest'
import { contribute } from '@notrecode/kernel/contribution'
import { type Participant, withInvocation } from '@notrecode/kernel/invocation'
import { makeKernel } from '@notrecode/kernel/kernel'
import { Kernel } from '@notrecode/kernel/kernel-service'
import { defineOperation } from '@notrecode/kernel/operation'
import { definePlugin } from '@notrecode/kernel/plugin'
import { localInvocation } from '@notrecode/runtime'
import { personOnlyPlugin } from '@notrecode/runtime-contracts/person-only'
import { CallerClaims } from '@notrecode/transport/caller-claim'
import { connect } from '@notrecode/transport/client'
import { layerStaticTokens, serve } from '@notrecode/transport'
import { kernelConnection } from '@notrecode/tui'
import { Effect, Schema } from 'effect'

/**
 * A person's own click, key or command reaches an operation marked for a person from every surface: each one names the
 * person as the caller, never as somebody the surface acts for.
 */

const unlock = defineOperation({
  id: 'fixture.unlock',
  kind: 'mutation',
  personOnly: 'run `fixture unlock`',
  input: Schema.Struct({}),
  output: Schema.String,
  description: 'Fixture for a decision that belongs to a person',
})
const owner = definePlugin({
  id: 'owner',
  version: '1.0.0',
  operations: [unlock],
  setup: Effect.succeed([contribute(unlock).impl({ name: 'impl', run: () => Effect.succeed('done') })]),
})

const participant: Participant = { id: 'local', kind: 'human' }
const kernelOf = makeKernel([personOnlyPlugin, owner])

describe('what only a person may do, asked by that person', () => {
  it.effect('goes through from a command, and not from the shell of an agent’s turn', () =>
    Effect.gen(function* () {
      const kernel = yield* kernelOf
      const call = (turn?: { readonly agent: string; readonly thread: string }) =>
        kernel.invoke(unlock, {}).pipe(withInvocation(localInvocation({ participant, channel: 'cli', ...(turn === undefined ? {} : { turn }) })))
      assert.strictEqual(yield* call(), 'done')
      assert.strictEqual((yield* Effect.flip(call({ agent: 'agent:helper', thread: 'thread-1' })))._tag, 'OperationDenied')
    }).pipe(Effect.scoped),
  )

  it.effect('goes through from the terminal app', () =>
    Effect.gen(function* () {
      const terminal = kernelConnection({ kernel: yield* kernelOf, participant, invocation: () => localInvocation({ participant, project: null }) })
      assert.strictEqual(yield* terminal.invoke(unlock, {}), 'done')
    }).pipe(Effect.scoped),
  )

  it.layer(NodeSocket.layerWebSocketConstructor, { excludeTestServices: true })(it => {
    it.effect('goes through from the web page, and not when the owner’s token names an agent', () =>
      Effect.gen(function* () {
        const tokens = new Map([['owner-token', { participant, scope: {}, owner: true }]])
        const server = yield* serve({ expose: ['fixture.unlock'] }).pipe(
          Effect.provideService(Kernel, yield* kernelOf),
          Effect.provide(layerStaticTokens(tokens)),
        )
        const page = yield* connect(server.wsUrl, { token: 'owner-token' })
        assert.strictEqual(yield* page.invoke(unlock, {}), 'done')
        const shell = yield* connect(CallerClaims.at(server.wsUrl, { agent: 'agent:helper' }), { token: 'owner-token' })
        assert.strictEqual((yield* Effect.flip(shell.invoke(unlock, {})))._tag, 'OperationDenied')
      }),
    )
  })
})
