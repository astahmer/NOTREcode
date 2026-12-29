// @vitest-environment happy-dom
import { IslandEvents } from '@notrecode/web-plugin'
import { HtmlLocator, HtmlScene } from '@effect/ui/html/testing'
import { Locator } from '@effect/ui/testing'
import { describe, it } from '@effect/vitest'
import { DoctorReport, type DoctorFinding } from '@notrecode/runtime-contracts/doctor'
import { HealthTarget } from '@notrecode/runtime-contracts/health'
import { Effect, Schema } from 'effect'
import { HealthEntry } from '../src/health-contracts.ts'
import { Dismiss, HealthMessage, HealthNoDeps, LoadHealth, RunDoctor, StartThread } from '../src/ui/health.ts'

/**
 * Start a thread from a failure or a doctor finding (Settings > Health): only a failing row and a warning or failing check
 * offer it; a row with a link to an open thread says Open thread; the page opens a new thread with its text in one command,
 * and an open thread is opened without one; the text stays under the row until it is dismissed; with the threads plugin
 * off, no row offers a thread.
 */

const at = 1_766_000_000_000

const entry = (input: { readonly key: string; readonly problem: string; readonly state: 'failing' | 'recovered' }): HealthEntry =>
  Schema.decodeUnknownSync(HealthEntry)({
    key: input.key,
    source: 'usage.record',
    problem: input.problem,
    hint: 'Check the database with `notre doctor`.',
    state: input.state,
    count: 2,
    firstAt: at - 86_400_000,
    lastAt: at - 60_000,
    lastError: null,
    notifiedAt: null,
  })

const failing = entry({ key: 'usage.record|a model call was not recorded', problem: 'a model call was not recorded', state: 'failing' })
const recovered = entry({ key: 'tracing.otlp|the export failed', problem: 'the export failed', state: 'recovered' })

const finding = (check: string, status: DoctorFinding['status']): DoctorFinding => ({
  check,
  status,
  summary: `${check} is ${status}`,
  hint: status === 'ok' || status === 'skipped' ? null : 'Run `notre doctor --fix`.',
})

const report = Schema.decodeUnknownSync(DoctorReport)({
  worst: 'fail',
  findings: [
    finding('installation.tokens', 'warn'),
    finding('installation.database', 'fail'),
    finding('installation.clock', 'ok'),
    finding('installation.plugins', 'skipped'),
  ],
})

const inEntry = (key: string, locator: Locator.Locator) => Locator.inside(Locator.attr('data-health', key), locator)
const inCheck = (check: string, locator: Locator.Locator) => Locator.inside(Locator.attr('data-doctor-check', check), locator)
const startButton = HtmlLocator.role('button', { name: 'Start a thread' })
const openButton = HtmlLocator.role('button', { name: 'Open thread' })

describe('Health start a thread', () => {
  it.effect('a failure not seen since restart stays visible with its own count and a thread action', () =>
    Effect.gen(function* () {
      const s = yield* HtmlScene.make(HealthNoDeps, {})
      const old = { ...failing, state: 'unconfirmed' as const }
      s.resolve(LoadHealth, HealthMessage.Loaded({ entries: [old, recovered], now: at }))
        .expect(Locator.attr('id', 'health-summary'))
        .toHaveText('1 unconfirmed · 1 recovered')
        .expect(inEntry(old.key, Locator.attr('data-health-chip', 'unconfirmed')))
        .toHaveText('Unconfirmed')
        .expect(inEntry(old.key, Locator.text('Not seen since restart')))
        .toExist()
        .click(Locator.attr('data-health-toggle', old.key))
        .expect(inEntry(old.key, startButton))
        .toExist()
    }),
  )

  it.effect('a failing row and a warning or failing check offer Start a thread; a recovered row and passed checks offer nothing', () =>
    Effect.gen(function* () {
      const s = yield* HtmlScene.make(HealthNoDeps, {})
      s.resolve(LoadHealth, HealthMessage.Loaded({ entries: [failing, recovered], now: at, threads: { available: true, links: [] } }))
        .expect(inEntry(failing.key, startButton))
        .toExist()
        .expect(inEntry(recovered.key, Locator.attr('data-health-action', 'start-thread')))
        .toBeAbsent()
        .click(HtmlLocator.role('button', { name: 'Run doctor' }))
        .resolve(RunDoctor, HealthMessage.LoadedDoctor({ report, now: at }))
        .expect(inCheck('installation.tokens', startButton))
        .toExist()
        .expect(inCheck('installation.database', startButton))
        .toExist()
        .expect(inCheck('installation.clock', Locator.attr('data-health-action', 'start-thread')))
        .toBeAbsent()
        .expect(inCheck('installation.plugins', Locator.attr('data-health-action', 'start-thread')))
        .toBeAbsent()
    }),
  )

  it.effect('a row with an open thread says Open thread and opens that thread alone, never typing into it', () =>
    Effect.gen(function* () {
      const s = yield* HtmlScene.make(HealthNoDeps, {})
      s.resolve(
        LoadHealth,
        HealthMessage.Loaded({
          entries: [failing],
          now: at,
          threads: { available: true, links: [{ target: HealthTarget.row(failing.key), threadId: 'thread-1', title: 'Fix: a model call' }] },
        }),
      )
      s.expect(inEntry(failing.key, Locator.attr('data-health-action', 'start-thread'))).toBeAbsent()
      s.click(inEntry(failing.key, openButton)).emitted(IslandEvents.RunCommand({ command: 'thread.open', input: { threadId: 'thread-1', newTab: true } }))
    }),
  )

  it.effect('a press asks the server for the start, and the answer opens the thread before its text is typed in', () =>
    Effect.gen(function* () {
      const s = yield* HtmlScene.make(HealthNoDeps, {})
      s.resolve(LoadHealth, HealthMessage.Loaded({ entries: [failing], now: at, threads: { available: true, links: [] } }))
      s.click(inEntry(failing.key, startButton))
        .expectExact(StartThread.make({ target: HealthTarget.row(failing.key) }))
        .expect(inEntry(failing.key, HtmlLocator.role('button', { name: 'Starting…' })))
        .toExist()
        .resolve(
          StartThread,
          HealthMessage.StartedThread({
            target: HealthTarget.row(failing.key),
            threadId: 'thread-2',
            title: 'Fix: a model call',
            text: 'The failure, written.',
            existed: false,
          }),
        )
        .emitted(IslandEvents.RunCommand({ command: 'thread.open', input: { threadId: 'thread-2', newTab: true, draft: 'The failure, written.' } }))
        .expect(inEntry(failing.key, openButton))
        .toExist()
        .expect(inEntry(failing.key, Locator.attr('data-health-kept', HealthTarget.row(failing.key))))
        .toExist()
    }),
  )

  it.effect('an open thread that was found is opened, and nothing is typed into it', () =>
    Effect.gen(function* () {
      const s = yield* HtmlScene.make(HealthNoDeps, {})
      s.resolve(LoadHealth, HealthMessage.Loaded({ entries: [failing], now: at, threads: { available: true, links: [] } }))
      s.click(inEntry(failing.key, startButton))
        .resolve(
          StartThread,
          HealthMessage.StartedThread({
            target: HealthTarget.row(failing.key),
            threadId: 'thread-3',
            title: 'Fix: a model call',
            text: 'unused',
            existed: true,
          }),
        )
        .emitted(IslandEvents.RunCommand({ command: 'thread.open', input: { threadId: 'thread-3', newTab: true } }))
    }),
  )

  it.effect('the text of a start stays under its row until the row is dismissed', () =>
    Effect.gen(function* () {
      const s = yield* HtmlScene.make(HealthNoDeps, {})
      s.resolve(LoadHealth, HealthMessage.Loaded({ entries: [failing], now: at, threads: { available: true, links: [] } }))
        .click(inEntry(failing.key, startButton))
        .resolve(
          StartThread,
          HealthMessage.StartedThread({
            target: HealthTarget.row(failing.key),
            threadId: 'thread-5',
            title: 'Fix: a model call',
            text: 'The failure, written.',
            existed: false,
          }),
        )
        .emitted(IslandEvents.RunCommand({ command: 'thread.open', input: { threadId: 'thread-5', newTab: true, draft: 'The failure, written.' } }))
        .expect(inEntry(failing.key, Locator.attr('data-health-kept', HealthTarget.row(failing.key))))
        .toExist()
        .click(inEntry(failing.key, HtmlLocator.role('button', { name: 'Dismiss' })))
        .resolve(Dismiss, HealthMessage.Dismissed({ key: failing.key, removed: true }))
        .expectExact(LoadHealth)
        .resolve(LoadHealth, HealthMessage.Loaded({ entries: [], now: at, threads: { available: true, links: [] } }))
        .expect(inEntry(failing.key, Locator.attr('data-health-kept', HealthTarget.row(failing.key))))
        .toBeAbsent()
    }),
  )

  it.effect('a failed start shows its message under the row that was pressed, and the button is back', () =>
    Effect.gen(function* () {
      const s = yield* HtmlScene.make(HealthNoDeps, {})
      s.resolve(LoadHealth, HealthMessage.Loaded({ entries: [failing], now: at, threads: { available: true, links: [] } }))
        .click(inEntry(failing.key, startButton))
        .resolve(StartThread, HealthMessage.StartFailed({ target: HealthTarget.row(failing.key), message: 'No thread was started. Nothing was changed.' }))
        .expect(inEntry(failing.key, HtmlLocator.role('alert')))
        .toExist()
        .expect(inEntry(failing.key, startButton))
        .toExist()
    }),
  )

  it.effect('a failed start on a doctor check shows its message under that check', () =>
    Effect.gen(function* () {
      const s = yield* HtmlScene.make(HealthNoDeps, {})
      s.resolve(LoadHealth, HealthMessage.Loaded({ entries: [], now: at, threads: { available: true, links: [] } }))
        .click(HtmlLocator.role('button', { name: 'Run doctor' }))
        .resolve(RunDoctor, HealthMessage.LoadedDoctor({ report, now: at }))
        .click(inCheck('installation.database', startButton))
        .resolve(StartThread, HealthMessage.StartFailed({ target: HealthTarget.check('installation.database'), message: 'The thread could not be read.' }))
        .expect(inCheck('installation.database', HtmlLocator.role('alert')))
        .toExist()
        .expect(inCheck('installation.tokens', HtmlLocator.role('alert')))
        .toBeAbsent()
    }),
  )

  it.effect('a list read that ends or fails while a start waits leaves the start waiting, and clears no error of its own', () =>
    Effect.gen(function* () {
      const s = yield* HtmlScene.make(HealthNoDeps, {})
      s.resolve(LoadHealth, HealthMessage.Loaded({ entries: [failing], now: at, threads: { available: true, links: [] } }))
        .click(inEntry(failing.key, startButton))
        .keepPending(StartThread)
        .click(HtmlLocator.role('button', { name: 'Re-check' }))
        .resolve(LoadHealth, HealthMessage.Loaded({ entries: [failing], now: at, threads: { available: true, links: [] } }))
        .expect(inEntry(failing.key, HtmlLocator.role('button', { name: 'Starting…' })))
        .toExist()
        .click(HtmlLocator.role('button', { name: 'Re-check' }))
        .resolve(LoadHealth, HealthMessage.Failed({ message: 'The list could not be read.' }))
        .expect(inEntry(failing.key, HtmlLocator.role('button', { name: 'Starting…' })))
        .toExist()
        .resolve(
          StartThread,
          HealthMessage.StartedThread({
            target: HealthTarget.row(failing.key),
            threadId: 'thread-4',
            title: 'Fix: a model call',
            text: 'The failure, written.',
            existed: false,
          }),
        )
        .emitted(IslandEvents.RunCommand({ command: 'thread.open', input: { threadId: 'thread-4', newTab: true, draft: 'The failure, written.' } }))
    }),
  )

  it.effect('with the threads plugin off, no row or check offers a thread button', () =>
    Effect.gen(function* () {
      const s = yield* HtmlScene.make(HealthNoDeps, {})
      s.resolve(LoadHealth, HealthMessage.Loaded({ entries: [failing], now: at, threads: { available: false, links: [] } }))
      s.expect(Locator.attr('data-health-action', 'start-thread')).toBeAbsent().expect(Locator.attr('data-health-action', 'open-thread')).toBeAbsent()
    }),
  )
})
