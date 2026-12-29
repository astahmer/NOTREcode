// @vitest-environment happy-dom
import { HtmlLocator, HtmlScene } from '@effect/ui/html/testing'
import { Locator } from '@effect/ui/testing'
import { assert, describe, it } from '@effect/vitest'
import { DoctorReport } from '@notrecode/runtime-contracts/doctor'
import { TextKit } from '@notrecode/runtime-contracts/text'
import { Effect, Schema } from 'effect'
import { HealthEntry } from '../src/health-contracts.ts'
import { HealthMessage, HealthNoDeps, LoadHealth, RunDoctor } from '../src/ui/health.ts'
import scenes from '../ui/scenes.ts'

/**
 * Run doctor on a busy installation (`health-many`: 27 failure rows, and a report of 6 warnings and 17 passed checks).
 * The doctor has its own running state: the section appears in the press's own update and says it is checking, the
 * report answers above the failure list with the time it ran, and a Re-check that answers meanwhile does not end it.
 */

const sceneOf = (id: string) => {
  const found = scenes.scenes.find(each => each.id === id)
  assert.isDefined(found, `scene ${id} is declared`)
  return found
}

/** The success output of one operation in one scene, decoded through the operation's own Schema. */
const outputOf = <A>(scene: string, operation: string, schema: Schema.Codec<A, unknown>): A => {
  const fixture = sceneOf(scene).fixtures.find(each => each.operation === operation)
  assert.isDefined(fixture, `${operation} is answered in scene ${scene}`)
  assert.isTrue(fixture.reply.ok, `${operation} succeeds in scene ${scene}`)
  return Schema.decodeUnknownSync(schema)(fixture.reply.ok ? fixture.reply.output : undefined)
}

const HealthListOutput = Schema.Struct({ entries: Schema.Array(HealthEntry) })

const entriesOf = (scene: string): ReadonlyArray<HealthEntry> => outputOf(scene, 'health.list', HealthListOutput).entries

const reportOf = (scene: string): typeof DoctorReport.Type => outputOf(scene, 'installation.doctor', DoctorReport)

/** The clock the list was read at, and the clock RunDoctor read when it started; a minute later for a second answer. */
const at = 1_796_490_000_000
const later = at + 60_000

const loaded = (scene: string) => HealthMessage.Loaded({ entries: [...entriesOf(scene)], now: at })

const button = (name: string) => HtmlLocator.role('button', { name })

const inDoctor = (locator: Locator.Locator) => Locator.inside(Locator.attr('data-doctor'), locator)

/** Whether the doctor section is drawn before the failure list, in document order. */
const doctorBeforeList = (root: Locator.Node): boolean => {
  const nodes = Locator.elements(root)
  const doctor = nodes.findIndex(node => node.attrs?.['data-doctor'] !== undefined)
  const list = nodes.findIndex(node => node.attrs?.id === 'health-list')
  return doctor >= 0 && list >= 0 && doctor < list
}

describe('Run doctor on a busy installation', () => {
  it.effect('a press shows the doctor is running at once, above the list; its answer keeps that place and says when it ran', () =>
    Effect.gen(function* () {
      const s = yield* HtmlScene.make(HealthNoDeps, {})
      const report = reportOf('health-many')
      s.resolve(LoadHealth, loaded('health-many'))
        .expect(Locator.attr('data-health'))
        .toHaveCount(6)
        .expect(Locator.attr('data-health-recovered'))
        .toHaveAttribute('aria-expanded', 'false')
        .click(Locator.attr('data-health-recovered'))
        .expect(Locator.attr('data-health'))
        .toHaveCount(27)
        .expect(Locator.attr('data-doctor'))
        .toBeAbsent()
        .click(button('Run doctor'))
        .expect(Locator.attr('data-doctor'))
        .toExist()
        .expect(button('Running doctor…'))
        .toHaveAttribute('aria-busy', 'true')
        .expect(button('Running doctor…'))
        .toHaveAttribute('disabled', '')
        .expect(inDoctor(HtmlLocator.role('status')))
        .toHaveText('Checking this installation…')
      assert.isTrue(doctorBeforeList(s.root), 'the doctor section is drawn before the failure list while it runs')
      s.resolve(RunDoctor, HealthMessage.LoadedDoctor({ report, now: at }))
        .expect(Locator.attr('data-doctor-worst', 'warn'))
        .toHaveText('6 warnings · 17 passed')
        .expect(Locator.attr('data-doctor-ran'))
        .toHaveText(`Ran at ${TextKit.time({ at })}`)
        .expect(inDoctor(HtmlLocator.role('status')))
        .toHaveText('6 warnings · 17 passed')
        .expect(Locator.attr('data-doctor-status', 'warn'))
        .toHaveCount(6)
        .expect(button('Run doctor'))
        .toHaveAttribute('disabled', false)
      assert.isTrue(doctorBeforeList(s.root), 'the report keeps its place above the failure list after the answer')
    }),
  )

  it.effect('a Run doctor that fails shows its own error in the section, keeps the earlier report with its time, and works again', () =>
    Effect.gen(function* () {
      const s = yield* HtmlScene.make(HealthNoDeps, {})
      const report = reportOf('health-many')
      const message = 'OperationDenied: installation.doctor is not exposed by this server'
      s.resolve(LoadHealth, loaded('health-many'))
        .click(button('Run doctor'))
        .resolve(RunDoctor, HealthMessage.LoadedDoctor({ report, now: at }))
        .click(button('Run doctor'))
        .resolve(RunDoctor, HealthMessage.FailedDoctor({ message, now: later }))
        .expect(inDoctor(HtmlLocator.role('alert')))
        .toExist()
        .expect(inDoctor(Locator.attr('data-panel-error-message')))
        .toHaveText(message)
        .expect(inDoctor(Locator.text(`Tried at ${TextKit.time({ at: later })}`)))
        .toExist()
        .expect(Locator.attr('data-doctor-ran'))
        .toHaveText(`Ran at ${TextKit.time({ at })}`)
        .expect(Locator.attr('data-doctor-worst', 'warn'))
        .toHaveText('6 warnings · 17 passed')
        .expect(button('Run doctor'))
        .toHaveAttribute('disabled', false)
        .expect(button('Run doctor'))
        .toHaveAttribute('aria-busy', 'false')
        .click(button('Run doctor'))
        .expectExact(RunDoctor.make({}))
        .resolve(RunDoctor, HealthMessage.LoadedDoctor({ report, now: later }))
    }),
  )

  it.effect('a Re-check that answers while Run doctor runs does not end the running state', () =>
    Effect.gen(function* () {
      const s = yield* HtmlScene.make(HealthNoDeps, {})
      s.resolve(LoadHealth, loaded('health-many'))
        .click(button('Run doctor'))
        .keepPending(RunDoctor)
        .click(button('Re-check'))
        .resolve(LoadHealth, loaded('health-many'))
        .expect(button('Running doctor…'))
        .toHaveAttribute('disabled', '')
        .expect(inDoctor(HtmlLocator.role('status')))
        .toHaveText('Checking this installation…')
        .resolve(RunDoctor, HealthMessage.LoadedDoctor({ report: reportOf('health-many'), now: at }))
    }),
  )

  it.effect('the passed checks fold into one closed line, which opens on a press', () =>
    Effect.gen(function* () {
      const s = yield* HtmlScene.make(HealthNoDeps, {})
      const report = reportOf('health-many')
      s.resolve(LoadHealth, loaded('health-many'))
        .click(button('Run doctor'))
        .resolve(RunDoctor, HealthMessage.LoadedDoctor({ report, now: at }))
        .expect(Locator.attr('data-doctor-passed'))
        .toHaveText('17 passed')
        .expect(Locator.attr('data-doctor-passed'))
        .toHaveAttribute('aria-expanded', 'false')
        .expect(Locator.attr('data-doctor-check', 'home'))
        .toBeAbsent()
        .expect(Locator.attr('data-doctor-check', 'backup'))
        .toExist()
        .click(Locator.attr('data-doctor-passed'))
        .expect(Locator.attr('data-doctor-passed'))
        .toHaveAttribute('aria-expanded', 'true')
        .expect(Locator.attr('data-doctor-check', 'home'))
        .toExist()
        .expect(Locator.attr('data-doctor-check', 'clock'))
        .toExist()
    }),
  )
})
