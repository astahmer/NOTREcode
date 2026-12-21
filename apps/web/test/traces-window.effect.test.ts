// @vitest-environment happy-dom
import { assert, describe, it } from '@effect/vitest'
import { tracesList } from '@notrecode/observability/traces'
import { Effect, Layer, Schema } from 'effect'
import { SceneKernel } from '@notrecode/web-testing/scenes/kernel'
import { mountIsland } from '../src/web/effect-ui/island.ts'
import { KernelClient } from '../src/web/kernel-client.ts'
import { Traces, TracesEvents } from '@notrecode/observability/ui/traces'
import { appeared } from './fixtures/appeared.ts'

/**
 * Settings › Traces lists the newest traces, and the page stores one for each of its own reads: opening Settings on a
 * phone stored 45 of them after a turn (measured on the traces-phone system test, 2026-12-04), and the shared panel page
 * (ed2b57d75) and the Settings shell added more, so a window of 50 no longer reached the turn a person had just run.
 * The window is twice what two Settings visits store, with room for the reads a person's Refresh adds.
 */
const Asked = Schema.Struct({ limit: Schema.Number })

describe('Settings › Traces reads a window past the page’s own reads', () => {
  it.effect('asks traces.list for at least 150 traces', () =>
    Effect.gen(function* () {
      // No fixture for traces.list: the scene refuses it and keeps the input the view sent, which is what this reads.
      const scene = yield* SceneKernel.make({ scene: 'traces-window', fixtures: [] })
      const element = yield* Effect.acquireRelease(
        Effect.sync(() => document.body.appendChild(document.createElement('div'))),
        created => Effect.sync(() => created.remove()),
      )
      yield* mountIsland({
        component: Traces,
        events: TracesEvents,
        props: {},
        element,
        layer: Layer.succeed(KernelClient, KernelClient.of(scene.client)),
        onEvent: () => undefined,
      })
      yield* appeared(element, '#traces')
      const asked = (yield* scene.refusals).find(refusal => refusal.operation === tracesList.id)
      assert.isDefined(asked, 'the view read the list')
      assert.isAtLeast(Schema.decodeUnknownSync(Asked)(asked?.input).limit, 150)
    }).pipe(Effect.scoped),
  )
})
