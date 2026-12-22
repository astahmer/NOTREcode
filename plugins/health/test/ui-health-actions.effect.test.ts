// @vitest-environment happy-dom
import { HtmlLocator, HtmlScene } from '@effect/ui/html/testing'
import { Locator, Story } from '@effect/ui/testing'
import { assert, describe, it } from '@effect/vitest'
import { HealthEntry } from '../src/health-contracts.ts'
import { DoctorReport } from '@notrecode/runtime-contracts/doctor'
import { Effect, Schema } from 'effect'
import { CopyHint, HealthMessage, HealthNoDeps, LoadHealth, RunDoctor } from '../src/ui/health.ts'

/**
 * Health's actions (golden rule 11: every surface names the one next step): a hint that names a command makes that
 * command one tap to copy, so nobody retypes it from a screenshot, and a finding or the whole list can be read again
 * once its cause is fixed. A hint that names no command stays plain text — an empty copy button would be a dead end.
 *
 * The entries are written here rather than taken from a scene: the fixtures in `plugins/health/ui/scenes.ts`
 * (the values the screenshots and `health.effect.test.ts` render) carry the hints a captured moment shows, and a
 * command that a person fixes a failure with is what this file is about.
 */

const at = 1_766_000_000_000

/** One failure as `health.list` sends it, decoded through the operation's own Schema. */
const failure = (input: {
  readonly key: string
  readonly source: string
  readonly problem: string
  readonly hint: string
  readonly state: 'failing' | 'recovered'
  readonly count: number
}): HealthEntry =>
  Schema.decodeUnknownSync(HealthEntry)({
    key: input.key,
    source: input.source,
    problem: input.problem,
    hint: input.hint,
    state: input.state,
    count: input.count,
    firstAt: at - 86_400_000,
    lastAt: at - 60_000,
    lastError: null,
    notifiedAt: null,
  })

/** The failure a person can fix by pasting one command: its hint names that command in backticks. */
const commandable = failure({
  key: 'usage.record|the usage write failed',
  source: 'usage.record',
  problem: 'the usage write failed',
  hint: 'Run `notre doctor --fix`, then retry the write from Settings › Health.',
  state: 'failing',
  count: 2,
})

/** A failure whose hint is prose with no command in it: nothing to copy. */
const proseOnly = failure({
  key: 'tracing.otlp|the export failed',
  source: 'tracing.otlp',
  problem: 'the export failed',
  hint: 'Set an OTLP endpoint in Settings › Tracing, then retry the export.',
  state: 'recovered',
  count: 1,
})

const commandOf = (entry: HealthEntry): string => {
  const found = /`([^`]+)`/.exec(entry.hint)?.[1] ?? ''
  assert.notStrictEqual(found, '', `${entry.key} names a command`)
  return found
}

const report = (findings: ReadonlyArray<{ check: string; status: 'ok' | 'warn' | 'fail' | 'skipped'; summary: string; hint: string | null }>) =>
  Schema.decodeUnknownSync(DoctorReport)({ worst: 'fail', findings: [...findings] })

const inEntry = (key: string, locator: Locator.Locator) => Locator.inside(Locator.attr('data-health', key), locator)

describe('Health actions', () => {
  it.effect('a hint that names a command draws a copy button holding exactly that command', () =>
    Effect.gen(function* () {
      const command = commandOf(commandable)
      const s = yield* HtmlScene.make(HealthNoDeps, {})
      s.resolve(LoadHealth, HealthMessage.Loaded({ entries: [commandable], now: at }))
        .expect(inEntry(commandable.key, Locator.attr('data-copy-hint', command)))
        .toExist()
        .expect(inEntry(commandable.key, Locator.inside(Locator.attr('data-copy-hint', command), Locator.text(command, { exact: true }))))
        .toExist()
        .click(inEntry(commandable.key, HtmlLocator.role('button', { name: `Copy ${command}` })))
        .expectExact(CopyHint.make({ text: command }))
        .resolve(CopyHint, HealthMessage.CopiedHint({ text: command }))
        .expect(Locator.text(`Copied ${command}.`))
        .toExist()
    }),
  )

  it.effect('a hint with no command stays plain text: no copy button, and the prose is still shown', () =>
    Effect.gen(function* () {
      const s = yield* HtmlScene.make(HealthNoDeps, {})
      s.resolve(LoadHealth, HealthMessage.Loaded({ entries: [proseOnly], now: at }))
        .click(Locator.attr('data-health-toggle', proseOnly.key))
        .expect(inEntry(proseOnly.key, Locator.text(proseOnly.hint)))
        .toExist()
        .expect(inEntry(proseOnly.key, Locator.attr('data-copy-hint')))
        .toBeAbsent()
    }),
  )

  it.effect('a copy the browser refuses says to copy it by hand, and nothing claims it copied', () =>
    Effect.gen(function* () {
      const command = commandOf(commandable)
      const s = yield* Story.make(HealthNoDeps, {})
      s.resolve(LoadHealth, HealthMessage.Loaded({ entries: [commandable], now: at }))
      s.send(HealthMessage.ClickedCopyHint({ text: command })).expectExact(CopyHint.make({ text: command }))
      s.resolve(CopyHint, HealthMessage.Failed({ message: `Could not copy ${command} — select it and copy it by hand.` }))
      assert.include(s.model.error, `Could not copy ${command}`)
      assert.strictEqual(s.model.notice, '')
    }),
  )

  it.effect('one Re-check over the list reads it again, and no row carries a button row of its own', () =>
    Effect.gen(function* () {
      const s = yield* HtmlScene.make(HealthNoDeps, {})
      s.resolve(LoadHealth, HealthMessage.Loaded({ entries: [commandable, proseOnly], now: at }))
        .expect(inEntry(commandable.key, HtmlLocator.role('button', { name: 'Re-check' })))
        .toBeAbsent()
        .expect(Locator.attr('id', 'health-summary'))
        .toHaveText('1 failing · 1 recovered')
        .click(HtmlLocator.role('button', { name: 'Re-check' }))
        .expectExact(LoadHealth)
        .resolve(LoadHealth, HealthMessage.Loaded({ entries: [proseOnly], now: at }))
        .expect(Locator.attr('data-health', commandable.key))
        .toBeAbsent()
    }),
  )

  it.effect('the doctor’s checks come back ordered: fails, then warns, then oks, then the checks that never ran', () =>
    Effect.gen(function* () {
      const s = yield* HtmlScene.make(HealthNoDeps, {})
      s.resolve(LoadHealth, HealthMessage.Loaded({ entries: [], now: at }))
        .click(HtmlLocator.role('button', { name: 'Run doctor' }))
        .expectExact(RunDoctor.make({}))
        .resolve(
          RunDoctor,
          HealthMessage.LoadedDoctor({
            report: report([
              { check: 'home', status: 'ok', summary: 'the home directory is writable', hint: null },
              { check: 'trust', status: 'skipped', summary: 'the project is not trusted', hint: null },
              { check: 'database', status: 'warn', summary: 'the database is 1 800 MB', hint: 'Run `notre installation backup`, then prune settled runs.' },
              { check: 'plugins', status: 'fail', summary: 'a plugin is not installed', hint: 'Run `notre plugins install x`, then re-check.' },
            ]),
          }),
        )
        .expect(Locator.attr('data-doctor-check', 'plugins'))
        .toExist()
      assert.deepStrictEqual(
        s.all(Locator.attr('data-doctor-check')).map(node => node.attrs?.['data-doctor-check']),
        ['plugins', 'database', 'home', 'trust'],
      )
    }),
  )

  it.effect('a doctor finding’s hint names its command too, so the fix it offers is one tap from the report', () =>
    Effect.gen(function* () {
      const s = yield* HtmlScene.make(HealthNoDeps, {})
      s.resolve(LoadHealth, HealthMessage.Loaded({ entries: [], now: at }))
        .click(HtmlLocator.role('button', { name: 'Run doctor' }))
        .resolve(
          RunDoctor,
          HealthMessage.LoadedDoctor({
            report: report([
              { check: 'database', status: 'warn', summary: 'the database is 1 800 MB', hint: 'Run `notre installation backup`, then prune settled runs.' },
            ]),
          }),
        )
        .click(Locator.inside(Locator.attr('data-doctor-check', 'database'), HtmlLocator.role('button', { name: 'Copy notre installation backup' })))
        .expectExact(CopyHint.make({ text: 'notre installation backup' }))
        .resolve(CopyHint, HealthMessage.CopiedHint({ text: 'notre installation backup' }))
        .expect(Locator.text('Copied notre installation backup.'))
        .toExist()
    }),
  )
})
