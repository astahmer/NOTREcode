// @vitest-environment happy-dom
import { assert, describe, it } from '@effect/vitest'
import { healthList } from '../src/health-contracts.ts'
import { installationDoctor } from '@notrecode/runtime-contracts/doctor'
import { Effect, Exit, Option, Schema } from 'effect'
import scenes from '../ui/scenes.ts'
import { SceneIndex } from '@notrecode/ui-scenes/discovery'
import { SceneKernel } from '@notrecode/ui-scenes/kernel'
import { HealthMessage } from '../src/ui/health.ts'

/**
 * The scene tooling against the real Health island: the declaration answers exactly the operations the island's Commands
 * call, each fixture decodes through the operation's own output Schema, and a call the scene does not answer is refused
 * with the kernel's own failure. This is what keeps a fixture honest — a renamed operation or a drifted shape fails here,
 * not in a capture nobody reads.
 */

const scene = (id: string) => {
  const found = scenes.scenes.find(each => each.id === id)
  assert.isDefined(found, `scene ${id} is declared`)
  return found
}

const kernelFor = (id: string) => Effect.runSync(SceneKernel.make({ scene: id, fixtures: scene(id).fixtures }))

/** The inputs the island's Commands send: `LoadHealth` reads recovered entries too, `RunDoctor` takes nothing. */
const listInput: typeof healthList.input.Type = { includeRecovered: true }

const doctorInput: typeof installationDoctor.input.Type = {}

/** The failure a faked call ended with, for the scenes that refuse it. */
const failureOf = <A, E>(effect: Effect.Effect<A, E>): E => Option.getOrThrow(Exit.findErrorOption(Effect.runSync(Effect.exit(effect))))

const answerOf = <A, E extends { readonly message: string }>(effect: Effect.Effect<A, E>): A => {
  const exit = Effect.runSync(Effect.exit(effect))
  if (Exit.isFailure(exit)) throw new Error(`the scene refused a call it declares: ${failureOf(effect).message}`)
  return exit.value
}

describe('Health scenes', () => {
  it('declares the entry states plus a phone viewport, each named for the plugin that owns it', () => {
    assert.deepStrictEqual(
      scenes.scenes.map(each => `${each.id} ${each.state} ${each.viewport}`),
      [
        'health-empty empty desktop',
        'health-loading loading desktop',
        'health-error error desktop',
        'health-populated populated desktop',
        'health-populated-doctor populated desktop',
        'health-phone phone phone',
        // The usage plugin's meter line shares the observability folder's scene file (owner round 38).
        'health-meter-populated populated desktop',
        'health-meter-stats populated desktop',
        'health-meter-tokens populated desktop',
        'health-meter-phone phone phone',
      ],
    )
    assert.deepStrictEqual(SceneIndex.ids([{ file: 'plugins/observability/ui/scenes.ts', scenes }]), [
      'health-empty',
      'health-error',
      'health-loading',
      'health-meter-phone',
      'health-meter-populated',
      'health-meter-stats',
      'health-meter-tokens',
      'health-phone',
      'health-populated',
      'health-populated-doctor',
    ])
  })

  it('answers health.list with entries that decode through HealthEntry, empty and populated alike', () => {
    assert.deepStrictEqual(answerOf(kernelFor('health-empty').client.invoke(healthList, listInput)).entries, [])
    const populated = answerOf(kernelFor('health-populated').client.invoke(healthList, listInput))
    assert.deepStrictEqual(
      populated.entries.map(entry => `${entry.key} ${entry.state} ${entry.count}`),
      ['usage.record|the usage write failed failing 3', 'inbox.observer|the observer threw recovered 1'],
    )
    // The island reads `entries` straight into its Loaded message, beside the clock it read them at: the same shape.
    assert.strictEqual(Schema.decodeUnknownSync(HealthMessage)({ _tag: 'Loaded', entries: populated.entries, now: 0 })._tag, 'Loaded')
  })

  it('the populated scene answers installation.doctor, and its report decodes as the doctor’s own output', () => {
    const report = answerOf(kernelFor('health-populated').client.invoke(installationDoctor, doctorInput))
    assert.strictEqual(report.worst, 'warn')
    assert.deepStrictEqual(
      report.findings.map(finding => `${finding.check} ${finding.status}`),
      ['home ok', 'database warn', 'trust skipped'],
    )
  })

  it('the error scene fails health.list with the message the UI shows, as the kernel’s own failure', () => {
    const kernel = kernelFor('health-error')
    assert.include(failureOf(kernel.client.invoke(healthList, listInput)).message, 'database is locked')
    // An expected error is an answer: nothing was refused, so nothing says the scene is incomplete.
    assert.deepStrictEqual(kernel.refusedCalls(), [])
  })

  it('the loading scene answers nothing, so the island waits on a read that never settles', () => {
    const kernel = kernelFor('health-loading')
    assert.include(failureOf(kernel.client.invoke(healthList, listInput)).message, 'health.list has no answer in scene health-loading')
    assert.deepStrictEqual(
      kernel.refusedCalls().map(refusal => refusal.operation),
      ['health.list'],
    )
  })

  it('a scene answers only what it declares: RunDoctor’s call is refused outside health-populated', () => {
    const failure = failureOf(kernelFor('health-phone').client.invoke(installationDoctor, doctorInput))
    assert.include(failure.message, 'installation.doctor has no answer in scene health-phone')
    assert.include(failure.hint, 'a scene never falls through to a live kernel')
  })
})
