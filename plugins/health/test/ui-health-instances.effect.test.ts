// @vitest-environment happy-dom
import { HtmlLocator, HtmlScene } from '@effect/ui/html/testing'
import { Locator } from '@effect/ui/testing'
import { assert, describe, it } from '@effect/vitest'
import { Effect, Schema } from 'effect'
import { HealthEntry } from '../src/health-contracts.ts'
import { HealthMessage, HealthNoDeps, LoadHealth, RunDoctor } from '../src/ui/health.ts'
import scenes from '../ui/scenes.ts'

/**
 * Two Health sections side by side (AGENTS.md, writing plugins rule 7): each keeps its own folds and its own doctor
 * report, so folding a row or running the doctor in one leaves the other as it was.
 */

const HealthListOutput = Schema.Struct({ entries: Schema.Array(HealthEntry) })

const populated = (): ReadonlyArray<HealthEntry> => {
  const fixture = scenes.scenes.find(each => each.id === 'health-populated')?.fixtures.find(each => each.operation === 'health.list')
  assert.isDefined(fixture, 'the populated scene answers health.list')
  assert.isTrue(fixture.reply.ok, 'health.list succeeds in the populated scene')
  return fixture.reply.ok ? Schema.decodeUnknownSync(HealthListOutput)(fixture.reply.output).entries : []
}

const opened = () => Effect.map(HtmlScene.make(HealthNoDeps, {}), s => s.resolve(LoadHealth, HealthMessage.Loaded({ entries: [...populated()], now: 0 })))

describe('two Health sections', () => {
  it.effect('folding a row and running the doctor in one leaves the other untouched', () =>
    Effect.gen(function* () {
      const first = yield* opened()
      const second = yield* opened()
      const failing = populated().find(entry => entry.state === 'failing')
      assert.isDefined(failing, 'the populated scene has a failing entry')
      const row = Locator.attr('data-health', failing.key)
      first.click(Locator.attr('data-health-toggle', failing.key)).expect(row).toHaveAttribute('data-open', 'false')
      first
        .click(HtmlLocator.role('button', { name: 'Run doctor' }))
        .resolve(RunDoctor, HealthMessage.LoadedDoctor({ report: { worst: 'ok', findings: [] }, now: 0 }))
        .expect(Locator.attr('data-doctor'))
        .toExist()
      second.expect(row).toHaveAttribute('data-open', 'true').expect(Locator.attr('data-doctor')).toBeAbsent()
    }),
  )
})
