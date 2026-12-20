import { assert, describe, it } from '@effect/vitest'
import { OperationDenied } from '@notrecode/kernel/errors'
import { CallerSession, type CallerSessionShape, CurrentInvocation } from '@notrecode/kernel/invocation'
import { makeKernel as makeBareKernel } from '@notrecode/kernel/kernel'
import type { KernelShape } from '@notrecode/kernel/kernel-service'
import { human } from '@notrecode/kernel-test/invocation'
import type { TransportClient } from '@notrecode/transport/client'
import { KernelClient } from '@notrecode/web-plugin/client'
import { Deferred, Effect, FileSystem, Layer, Path, Stream } from 'effect'
import { TestClock } from 'effect/testing'
import { pageCallOp, webmcpTab } from '../src/contracts.ts'
import { makeWebMcpPlugin } from '../src/plugin.ts'
import { pageAgent } from '../src/web/page-agent.ts'

/**
 * The page half of a pairing against the real plugin: an idle paired tab must not call the server on a timer. A
 * recording of an idle page (2026-12-19) showed `webmcp.tab` sent every 12 s, one long poll after another.
 */

/** The page's origin and paint clock in node: a frame that never comes, so the render watcher stays parked. */
Object.defineProperty(globalThis, 'location', { configurable: true, value: { origin: 'http://127.0.0.1:7340' } })
Object.defineProperty(globalThis, 'requestAnimationFrame', { configurable: true, value: () => 0 })

const owner = { id: 'owner', kind: 'human' } as const
const authority = { participant: owner, scope: {}, owner: true, grant: new Set([webmcpTab.id, 'webmcp.offers', 'webmcp.page', pageCallOp.id]) }
/** One transport: the tab's connection and the agent's call come from the same authenticated source. */
const source = {}
const credential = (connection?: { readonly pairedAt: number }): CallerSessionShape => ({
  source,
  connection,
  check: operation =>
    authority.grant.has(operation)
      ? Effect.succeed(authority)
      : Effect.fail(new OperationDenied({ operationId: operation, by: 'transport', reason: 'outside the current credential ceiling' })),
})
const browser = credential({ pairedAt: 0 })
const as =
  (session: CallerSessionShape) =>
  <A, E, R>(effect: Effect.Effect<A, E, R>) =>
    effect.pipe(Effect.provideService(CallerSession, session), Effect.provideService(CurrentInvocation, human(owner.id, { correlationId: 'test' })))

/** The page's `KernelClient` over the real kernel instead of a socket, on the tab's own connection, counting each call. */
const pageClient = (kernel: KernelShape, calls: Map<string, number>): TransportClient => ({
  participant: owner,
  invoke: (operation, input) =>
    Effect.suspend(() => {
      calls.set(operation.id, (calls.get(operation.id) ?? 0) + 1)
      return as(browser)(kernel.invoke(operation, input))
    }),
  invokeById: (operation, input) => as(browser)(kernel.invokeEncoded(operation, input)),
  stream: (operation, input) =>
    kernel
      .stream(operation, input)
      .pipe(Stream.provideService(CallerSession, browser), Stream.provideService(CurrentInvocation, human(owner.id, { correlationId: 'test' }))),
  generations: Stream.empty,
  status: Stream.empty,
  nextAttempt: Stream.empty,
  retryNow: Effect.void,
  protocol: Effect.succeed(2),
  backlog: Effect.succeed({ streams: 0, queued: 0 }),
})

const model = {}
type Message = { readonly _tag: 'Paired'; readonly id: string } | { readonly _tag: 'Ended'; readonly error: string }

describe('an idle paired tab', () => {
  it.effect('calls webmcp.tab once to pair and builds no controller, then nothing until a request arrives, which it still answers', () =>
    Effect.gen(function* () {
      const kernel = yield* makeBareKernel([makeWebMcpPlugin()]).pipe(Effect.provide(Layer.mergeAll(Path.layer, FileSystem.layerNoop({}))))
      const calls = new Map<string, number>()
      const paired = yield* Deferred.make<string>()
      let built = 0
      const agent = pageAgent<Message, object>({
        model: () => model,
        holds: () => true,
        autoPairing: () => false,
        openKinds: () => [],
        controller: () =>
          Effect.sync(() => {
            built += 1
            return { actions: () => [], state: () => ({ visible: true }), run: () => Effect.void }
          }),
        paired: pairing => ({ _tag: 'Paired', id: pairing.id }),
        ended: error => ({ _tag: 'Ended', error }),
      })
      yield* agent.pipe(
        Stream.runForEach(message => (message._tag === 'Paired' ? Deferred.succeed(paired, message.id) : Effect.die(message.error))),
        Effect.provideService(KernelClient, KernelClient.of(pageClient(kernel, calls))),
        Effect.forkScoped,
      )
      const pairing = yield* Deferred.await(paired)
      // Six idle minutes, past the five-minute abandonment, one twelve-second step at a time as a long poll would take them.
      for (let step = 0; step < 30; step++) yield* TestClock.adjust('12 seconds')
      assert.strictEqual(calls.get(webmcpTab.id), 1, 'only the Open: an idle tab sends no webmcp.tab')
      assert.strictEqual(built, 0, 'a paired tab loads its page actions and controller with the first agent request, not at pairing')

      const answer = yield* as(credential())(kernel.invoke(pageCallOp, { pairing, tool: 'page.state' }))
      assert.deepInclude(JSON.parse(answer.text), { visible: true }, 'the pushed request reached the tab and it answered')
      assert.strictEqual(calls.get(webmcpTab.id), 3, 'the request cost one Claim and one Finish')
      assert.strictEqual(built, 1, 'the first request built the controller')
    }).pipe(Effect.scoped),
  )
})
