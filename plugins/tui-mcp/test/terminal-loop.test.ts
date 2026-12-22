import { assert, describe, it } from '@effect/vitest'
import { OperationDenied } from '@notrecode/kernel/errors'
import { CallerSession, type CallerSessionShape, CurrentInvocation, type Invocation, type Participant } from '@notrecode/kernel/invocation'
import { makeKernel } from '@notrecode/kernel/kernel'
import type { OperationDef, StreamKind, UnaryKind } from '@notrecode/kernel/operation'
import { makeMemoryUiController, type UiSnapshot } from '@notrecode/ui-control'
import { Effect, Stream } from 'effect'
import { TestClock } from 'effect/testing'
import { tuiCallOp, tuiPairOp, tuiToolsOp } from '../src/contracts.ts'
import { makeTuiMcpPlugin } from '../src/plugin.ts'
import pairingFeature from '../src/tui/pairing.ts'

/**
 * The terminal's half over the real kernel: an idle paired terminal sends nothing, and a call reaches it the moment a
 * caller makes one. Every call the terminal's connection makes is counted, the way the transport would see it.
 */

const owner: Participant = { id: 'owner', kind: 'human' }
const person: Invocation = { participant: owner, scope: {}, correlationId: 'corr-owner' }
const grant: ReadonlySet<string> = new Set([tuiPairOp.id, 'tui.offers', tuiCallOp.id, tuiToolsOp.id])

const session = (): CallerSessionShape => ({
  source: {},
  connection: {},
  check: operation =>
    grant.has(operation)
      ? Effect.succeed({ owner: true, participant: owner, scope: {}, grant })
      : Effect.fail(new OperationDenied({ operationId: operation, by: 'transport', reason: 'outside the current credential ceiling' })),
})

const initial: UiSnapshot = {
  revision: 0,
  surface: 'web',
  place: { _tag: 'web', url: 'http://localhost/', route: 'home' },
  overlays: [],
  focus: null,
  items: [],
  composerLength: 0,
  islands: {},
}

describe('the terminal loop', () => {
  it.effect('sends nothing while idle and answers a call the moment one is made', () =>
    Effect.gen(function* () {
      const kernel = yield* makeKernel([makeTuiMcpPlugin()])
      const terminal = session()
      const calls = new Map<string, number>()
      const asTerminal = <A, E, R>(effect: Effect.Effect<A, E, R>) =>
        effect.pipe(Effect.provideService(CurrentInvocation, person), Effect.provideService(CallerSession, terminal))
      const connection = {
        invoke: <I, O, E>(operation: OperationDef<I, O, E, UnaryKind>, input: NoInfer<I>) =>
          Effect.suspend(() => {
            calls.set(operation.id, (calls.get(operation.id) ?? 0) + 1)
            return asTerminal(kernel.invoke(operation, input))
          }),
        stream: <I, O, E>(operation: OperationDef<I, O, E, StreamKind>, input: NoInfer<I>) =>
          kernel.stream(operation, input).pipe(Stream.provideService(CurrentInvocation, person), Stream.provideService(CallerSession, terminal)),
      }
      const opened = yield* asTerminal(kernel.invoke(tuiPairOp, { _tag: 'Open' }))
      if (opened._tag !== 'Opened') return yield* Effect.die('fixture failed to pair')
      const control = yield* makeMemoryUiController({ commands: [], snapshot: initial })
      const lease = pairingFeature.lease
      if (lease === undefined) return yield* Effect.die('the pairing feature declares no lease')
      yield* lease
        .loop({
          connection,
          pairing: opened.pairing,
          control,
          describe: () => [{ name: 'tui.frame.read', title: 'Read the frame', description: 'What the person sees.', readOnly: true, consequential: false }],
          invoke: () => Effect.succeed({ text: ' local  ● idle ' }),
          drawn: () => Effect.succeed(''),
        })
        .pipe(Effect.forkScoped)

      for (let tick = 0; tick < 20; tick++) yield* TestClock.adjust('12 seconds')
      assert.strictEqual(calls.get(tuiPairOp.id) ?? 0, 0, 'an idle terminal sends no tui.pair')

      const answered = yield* kernel
        .invoke(tuiCallOp, { pairing: opened.pairing, action: 'tui.frame.read', input: {} })
        .pipe(Effect.provideService(CurrentInvocation, person), Effect.provideService(CallerSession, session()))
      assert.include(answered.text, 'idle')
      assert.strictEqual(calls.get(tuiPairOp.id), 2, 'one Claim and one Finish answer the call')
    }).pipe(Effect.scoped),
  )
})
