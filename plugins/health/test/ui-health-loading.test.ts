// @vitest-environment happy-dom
import { Component } from '@effect/ui'
import { HtmlLocator, HtmlScene } from '@effect/ui/html/testing'
import { Locator } from '@effect/ui/testing'
import { assert, describe, it } from '@effect/vitest'
import { healthList } from '../src/health-contracts.ts'
import { Effect, Layer } from 'effect'
import scenes from '../ui/scenes.ts'
import { SceneKernel } from '@notrecode/ui-scenes/kernel'
import { KernelClient } from '@notrecode/web-plugin/client'
import { Dismiss, HealthMessage, HealthNoDeps, LoadHealth, RunDoctor } from '../src/ui/health.ts'

/**
 * Health while `health.list` is still in flight: a person who opens Settings › Health sees that the read is running, not
 * "No background failure reported". The empty state is a claim about the installation, and nobody can make it before the
 * read answers — so the view says it is loading and names nothing, and only the real read can replace it.
 *
 * Red-first: before the loading state, the first two cases failed because the island rendered its empty state while the
 * read was pending, and the last one failed because nothing said a read was running.
 */

/** The scenes the reads use, as the declaration holds them. */
const fixtureScene = (id: string) => {
  const found = scenes.scenes.find(each => each.id === id)
  assert.isDefined(found, `scene ${id} is declared`)
  return found
}

/**
 * Health with its real Commands, reading a scene's fake kernel: the same component the Settings tab mounts, so what the
 * test asserts is what a person would see.
 */
const healthOn = (kernel: SceneKernel) =>
  HealthNoDeps.pipe(Component.provide([LoadHealth.layer, Dismiss.layer, RunDoctor.layer, Layer.succeed(KernelClient, KernelClient.of(kernel.client))]))

describe('Health while the read is in flight', () => {
  it.effect('says the read is running, and does not claim there is no background failure', () =>
    Effect.gen(function* () {
      const kernel = yield* SceneKernel.make({ scene: 'health-loading', fixtures: [], park: operation => operation === healthList.id })
      const s = yield* HtmlScene.make(healthOn(kernel), {})
      // The read is meant to stay in flight — that is the state this scene shows — and the scene ends by acknowledging it.
      s.expect(Locator.attr('data-health-loading'))
        .toExist()
        .expect(Locator.attr('data-health-empty'))
        .toBeAbsent()
        .expect(Locator.attr('id', 'health-summary'))
        .toHaveText('Reading the background failures…')
        .expectHas(LoadHealth)
        .resolve(LoadHealth, HealthMessage.Loaded({ entries: [], now: 0 }))
    }),
  )

  it.effect('the empty state waits for the real answer, and arrives only once the read returns nothing', () =>
    Effect.gen(function* () {
      const kernel = yield* SceneKernel.make({ scene: 'health-loading', fixtures: [], park: operation => operation === healthList.id })
      const s = yield* HtmlScene.make(healthOn(kernel), {})
      s.expect(Locator.attr('data-health-empty')).toBeAbsent()
      s.resolve(LoadHealth, HealthMessage.Loaded({ entries: [], now: 0 }))
      s.expect(Locator.attr('data-health-empty')).toExist()
    }),
  )

  it.effect('a failed read replaces the loading state with the alert, never with the empty state', () =>
    Effect.gen(function* () {
      const kernel = yield* SceneKernel.make({ scene: 'health-error', fixtures: fixtureScene('health-error').fixtures })
      const s = yield* HtmlScene.make(healthOn(kernel), {})
      s.expect(Locator.attr('data-health-loading')).toExist()
      s.resolve(LoadHealth, HealthMessage.Failed({ message: 'HealthStoreError: database is locked — check the SQLite file' }))
      s.expect(Locator.attr('data-health-loading')).toBeAbsent()
      s.expect(HtmlLocator.role('alert')).toHaveText('HealthStoreError: database is locked — check the SQLite file')
      s.expect(Locator.attr('data-health-empty')).toBeAbsent()
    }),
  )
})
