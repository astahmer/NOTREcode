// @vitest-environment happy-dom
import { HtmlLocator, HtmlScene } from '@effect/ui/html/testing'
import { Locator, Story } from '@effect/ui/testing'
import { assert, describe, it } from '@effect/vitest'
import { HealthEntry } from '../src/health-contracts.ts'
import { DoctorReport } from '@notrecode/runtime-contracts/doctor'
import { Effect, Schema } from 'effect'
import scenes from '../ui/scenes.ts'
import { Dismiss, HealthMessage, HealthNoDeps, LoadHealth, RunDoctor } from '../src/ui/health.ts'

/**
 * The Health section (`plans/work/ui-parity.md` §4.8): the background failures `health.list` folds by source and problem,
 * each with its recovery hint and a Dismiss (`health.dismiss`), plus "Run doctor" (`installation.doctor`) and what each
 * check found. A failure that would only be in a log reaches the person who can fix it.
 *
 * The values are the plugin's scenes (`plugins/health/ui/scenes.ts`): the same fixtures the browser showcase and
 * the screenshots render, decoded through the operations' own Schemas by the scene's fake kernel. A migrated case asserts
 * the same text, the same commands and the same events as before — only where its data comes from changed.
 */

/** The success fixture of one operation in one scene, or a failed test: a case never runs on a scene that lacks it. */
const outputOf = (scene: string, operation: string) => {
  const found = scenes.scenes.find(each => each.id === scene)
  assert.isDefined(found, `scene ${scene} is declared`)
  const fixture = found.fixtures.find(each => each.operation === operation)
  assert.isDefined(fixture, `${operation} is answered in scene ${scene}`)
  assert.isTrue(fixture.reply.ok, `${operation} succeeds in scene ${scene}`)
  return fixture.reply.ok ? fixture.reply.output : undefined
}

/** The `health.list` output of a scene, decoded through that operation's own Schema. */
const HealthListOutput = Schema.Struct({ entries: Schema.Array(HealthEntry) })

/** The `health.list` entries a scene shows, decoded through the operation's own Schema, as the island's Loaded takes them. */
const entriesOf = (scene: string): ReadonlyArray<HealthEntry> =>
  Schema.encodeSync(HealthListOutput)(Schema.decodeUnknownSync(HealthListOutput)(outputOf(scene, 'health.list'))).entries

/** The error a scene's read fails with, as the island reports it. */
const errorOf = (scene: string): string => {
  const found = scenes.scenes.find(each => each.id === scene)?.fixtures.find(each => each.operation === 'health.list')
  assert.isDefined(found, `scene ${scene} answers health.list`)
  assert.isFalse(found.reply.ok, `health.list fails in scene ${scene}`)
  return found.reply.error
}

/** `installation.doctor`'s report in the populated scene, decoded through the operation's own Schema. */
const doctorOf = (scene: string): typeof DoctorReport.Type =>
  Schema.encodeSync(DoctorReport)(Schema.decodeUnknownSync(DoctorReport)(outputOf(scene, 'installation.doctor')))

const button = (name: string) => HtmlLocator.role('button', { name })

const inEntry = (key: string, locator: Locator.Locator) => Locator.inside(Locator.attr('data-health', key), locator)

/** The scenes' clock: their failures happened a minute and a day before it. */
const now = 1_796_490_000_000

const loaded = (entries: ReadonlyArray<HealthEntry>) => HealthMessage.Loaded({ entries: [...entries], now })

describe('Health on Effect UI', () => {
  it.effect('scene: with no background failure it says so', () =>
    Effect.gen(function* () {
      const s = yield* HtmlScene.make(HealthNoDeps, {})
      s.resolve(LoadHealth, loaded(entriesOf('health-empty')))
        .expect(Locator.attr('data-health-empty'))
        .toHaveText('No background failures')
    }),
  )

  it.effect('scene: a failed read shows why as an alert, and no empty state claims there is none', () =>
    Effect.gen(function* () {
      const s = yield* HtmlScene.make(HealthNoDeps, {})
      s.resolve(LoadHealth, HealthMessage.Failed({ message: errorOf('health-error') }))
        .expect(HtmlLocator.role('alert'))
        .toHaveText(errorOf('health-error'))
        .expect(Locator.attr('data-health-empty'))
        .toBeAbsent()
    }),
  )

  it.effect('scene: a failing entry is titled by its problem, says its source, count and age, opens on its hint, and Dismiss removes it', () =>
    Effect.gen(function* () {
      const s = yield* HtmlScene.make(HealthNoDeps, {})
      const failing = entriesOf('health-populated')[0]
      assert.isDefined(failing, 'the populated scene has a failing entry')
      const key = failing.key
      s.resolve(LoadHealth, loaded(entriesOf('health-populated')))
        .expect(inEntry(key, Locator.attr('data-health-title')))
        .toHaveText('The usage write failed')
        .expect(inEntry(key, Locator.text(failing.source)))
        .toExist()
        .expect(inEntry(key, Locator.text(`${failing.count} failures`)))
        .toExist()
        .expect(inEntry(key, Locator.text('last 1m ago')))
        .toExist()
        .expect(inEntry(key, Locator.attr('data-health-chip', 'failing')))
        .toHaveText('Failing')
        .expect(inEntry(key, Locator.text(failing.hint)))
        .toExist()
        .expect(inEntry(key, Locator.text('SqlError: database is locked')))
        .toBeAbsent()
        .click(inEntry(key, button('Last error')))
        .expect(inEntry(key, Locator.text('SqlError: database is locked')))
        .toExist()
        .click(inEntry(key, button('Dismiss')))
        .expectExact(Dismiss.make({ key }))
        .resolve(Dismiss, HealthMessage.Dismissed({ key, removed: true }))
        .expect(Locator.text('Dismissed “The usage write failed”.'))
        .toExist()
        .expectExact(LoadHealth)
        .resolve(LoadHealth, loaded(entriesOf('health-empty')))
    }),
  )

  it.effect('the busy list puts failures first, folds the trace independently and keeps the recovered entries together', () =>
    Effect.gen(function* () {
      const s = yield* HtmlScene.make(HealthNoDeps, {})
      const entries = entriesOf('health-many')
      const first = entries[0]
      assert.isDefined(first)
      const toggle = Locator.attr('data-health-recovered')
      s.resolve(LoadHealth, loaded([...entries].reverse()))
        .expect(Locator.attr('data-health-state', 'failing'))
        .toHaveCount(5)
        .expect(Locator.attr('data-health-state', 'recovered'))
        .toBeAbsent()
        .expect(Locator.attr('data-health-error-text'))
        .toBeAbsent()
        .click(inEntry(first.key, button('Last error')))
        .expect(Locator.attr('data-health-error-text'))
        .toHaveCount(1)
        .click(toggle)
        .expect(Locator.attr('data-health-state', 'recovered'))
        .toHaveCount(21)
      const rows = Locator.elements(s.root).filter(node => node.attrs?.['data-health-state'] !== undefined)
      assert.strictEqual(rows[0]?.attrs?.['data-health-state'], 'failing')
      assert.strictEqual(rows[4]?.attrs?.['data-health-state'], 'failing')
      assert.strictEqual(rows[5]?.attrs?.['data-health-state'], 'unconfirmed')
      assert.strictEqual(rows[6]?.attrs?.['data-health-state'], 'recovered')
      s.click(toggle).expect(Locator.attr('data-health-state', 'recovered')).toBeAbsent()
    }),
  )

  it.effect('scene: a recovered entry says it recovered, folds its hint until pressed, and its count is what it was', () =>
    Effect.gen(function* () {
      const s = yield* HtmlScene.make(HealthNoDeps, {})
      const recovered = entriesOf('health-phone').find(entry => entry.state === 'recovered')
      assert.isDefined(recovered, 'the phone scene has a recovered entry')
      s.resolve(LoadHealth, loaded([recovered]))
        .expect(inEntry(recovered.key, Locator.attr('data-health-chip', 'recovered')))
        .toHaveText('Recovered')
        .expect(inEntry(recovered.key, Locator.text(`${recovered.count} failure`)))
        .toExist()
        .expect(inEntry(recovered.key, Locator.attr('data-health-hint')))
        .toBeAbsent()
        .click(Locator.attr('data-health-toggle', recovered.key))
        .expect(inEntry(recovered.key, Locator.attr('data-health-hint')))
        .toHaveText('Run notre doctor for the check that failed, then retry the delivery from Settings › Health.')
        .expect(inEntry(recovered.key, Locator.attr('data-copy-hint', 'notre doctor')))
        .toExist()
    }),
  )

  it.effect('scene: Run doctor lists each check with its status and hint', () =>
    Effect.gen(function* () {
      const s = yield* HtmlScene.make(HealthNoDeps, {})
      s.resolve(LoadHealth, loaded(entriesOf('health-populated')))
        .click(button('Run doctor'))
        .expectExact(RunDoctor.make({}))
        .resolve(RunDoctor, HealthMessage.LoadedDoctor({ report: doctorOf('health-populated'), now }))
        .expect(Locator.attr('data-doctor-worst', 'warn'))
        .toHaveText('1 warning · 1 passed · 1 skipped')
        .expect(Locator.attr('data-doctor-check', 'database'))
        .toExist()
        .expect(Locator.text('The database is 1 800 MB'))
        .toExist()
        .expect(Locator.text('Run notre installation backup, then prune settled runs.'))
        .toExist()
        .expect(Locator.text('`'))
        .toBeAbsent()
        // The passed and skipped checks fold into one line: the skipped one is read once the line opens.
        .click(Locator.attr('data-doctor-passed'))
        .expect(Locator.attr('data-doctor-status', 'skipped'))
        .toExist()
    }),
  )

  it.effect('scene: a healthy report says everything checked out', () =>
    Effect.gen(function* () {
      const s = yield* HtmlScene.make(HealthNoDeps, {})
      s.resolve(LoadHealth, loaded(entriesOf('health-empty')))
        .click(button('Run doctor'))
        .resolve(
          RunDoctor,
          HealthMessage.LoadedDoctor({
            report: { worst: 'ok', findings: [{ check: 'home', status: 'ok', summary: 'the home directory is writable', hint: null }] },
            now,
          }),
        )
        .expect(Locator.attr('data-doctor-worst', 'ok'))
        .toHaveText('Everything checked out.')
    }),
  )

  it.effect('scene: a doctor that could not run shows why as an alert', () =>
    Effect.gen(function* () {
      const s = yield* HtmlScene.make(HealthNoDeps, {})
      s.resolve(LoadHealth, loaded(entriesOf('health-empty')))
        .click(button('Run doctor'))
        .resolve(RunDoctor, HealthMessage.FailedDoctor({ message: 'OperationDenied: installation.doctor is not exposed by this server', now }))
        .expect(HtmlLocator.role('alert'))
        .toExist()
        .expect(Locator.attr('data-panel-error-message'))
        .toHaveText('OperationDenied: installation.doctor is not exposed by this server')
    }),
  )

  it.effect('story: Dismiss is busy until the read comes back, then the entry is gone', () =>
    Effect.gen(function* () {
      const s = yield* Story.make(HealthNoDeps, {})
      const failing = entriesOf('health-populated')[0]
      assert.isDefined(failing, 'the populated scene has a failing entry')
      s.resolve(LoadHealth, loaded([failing]))
      s.send(HealthMessage.ClickedDismiss({ key: failing.key }))
      assert.isTrue(s.model.busy)
      s.resolve(Dismiss, HealthMessage.Dismissed({ key: failing.key, removed: true })).resolve(LoadHealth, loaded([]))
      assert.isFalse(s.model.busy)
      assert.strictEqual(s.model.entries.length, 0)
      assert.strictEqual(s.model.notice, 'Dismissed “The usage write failed”.')
    }),
  )
})
