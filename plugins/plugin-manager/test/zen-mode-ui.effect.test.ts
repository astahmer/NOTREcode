// @vitest-environment happy-dom
import { HtmlLocator, HtmlScene } from '@effect/ui/html/testing'
import { Locator } from '@effect/ui/testing'
import { assert, describe, it } from '@effect/vitest'
import type { OperationDef, UnaryKind } from '@notrecode/kernel/operation'
import { KernelClient } from '@notrecode/web-plugin/client'
import { PageDialog, pageDialogs } from '@notrecode/web-plugin/dialog'
import { Command } from '@effect/ui'
import { Effect, Fiber, Schedule, Schema, Stream } from 'effect'
import type { PresetLeaveResult, RevertedItem } from '../src/contracts.ts'
import { Presets } from '../src/preset-document.ts'
import { zenModeSettingsSection } from '../src/ui-metadata.ts'
import { AskLeave, LeaveZen, leaveWords, PreviewLeave, readActive, TurnOnZen, ZenModeMessage, zenModeComponent } from '../src/ui/zen-mode.ts'

/** A question's words; these questions show no other part. */
const textOf = Schema.decodeUnknownSync(Schema.String)

/**
 * Settings › General › Zen mode: the one switch on the page. Enable applies the preset; Disable previews what goes back
 * in presets.leave before asking in the page dialog, and only the dialog's confirm writes. A failure says why and the
 * next step under the button.
 */

const restored = (id: string): RevertedItem => ({ kind: 'plugin', id, outcome: 'restored', reason: null })
const items = [restored('web'), restored('reviews')]
const edited: RevertedItem = { kind: 'plugin', id: 'threads', outcome: 'restored', reason: null, edited: ['listSort', 'listDisplay'] }
const preview: PresetLeaveResult = { pack: 'zen', items, files: [], generation: null }
const changedPreview: PresetLeaveResult = { pack: 'zen', items: [restored('web'), edited], files: [], generation: null }
const left: PresetLeaveResult = {
  pack: 'zen',
  items,
  files: [{ file: '<home>/config.json', change: 'plugins.builtin.web.config = {"phoneBar":{"places":[]}}' }],
  generation: { generation: 4, added: [], removed: [], changed: ['web'] },
}

/** The operation refuses with its own declared error, as the page receives it. */
const refuse = <I, O, E>(operation: OperationDef<I, O, E, UnaryKind>, error: unknown): Effect.Effect<never, E> =>
  operation.error === undefined
    ? Effect.die(`${operation.id} declares no error`)
    : Schema.decodeUnknownEffect(operation.error)(error).pipe(Effect.orDie, Effect.flatMap(Effect.fail))

const refusal = { _tag: 'PluginOperationFailed', message: 'the record cannot be read', hint: 'run notre presets catalog' }

/** A page client answering from a map, recording every operation id and input it is asked to run. */
const recording = (answers: Readonly<Record<string, PresetLeaveResult>>) => {
  const calls: Array<{ readonly operation: string; readonly input: unknown }> = []
  const client = KernelClient.of({
    participant: { id: 'local', kind: 'human' },
    invoke: (operation, input) =>
      Effect.suspend(() => {
        calls.push({ operation: operation.id, input })
        const answer = answers[operation.id]
        return answer === undefined ? refuse(operation, refusal) : Schema.decodeUnknownEffect(operation.output)(answer).pipe(Effect.orDie)
      }),
    invokeById: () => Effect.die('unused'),
    stream: () => Stream.empty,
    generations: Stream.empty,
    status: Stream.empty,
    nextAttempt: Stream.empty,
    retryNow: Effect.void,
    protocol: Effect.succeed(2),
    backlog: Effect.succeed({ streams: 0, queued: 0 }),
  })

  return { client, calls }
}

/** The page dialog the command opened, awaited as a signal (the ask starts on its own fiber). */
const pendingDialog = Effect.suspend(() => {
  const pending = pageDialogs.pending()
  return pending === undefined ? Effect.fail('no dialog yet') : Effect.succeed(pending)
}).pipe(Effect.retry(Schedule.spaced('10 millis')), Effect.timeout('2 seconds'))

const call = <A>(effect: Effect.Effect<A, never, Command.FrameworkService>) => {
  // SAFETY: the command type names the page framework; these commands read none of it.
  return effect as Effect.Effect<A>
}

const turnOn = HtmlLocator.role('button', { name: 'Enable zen mode' })
const turnOff = HtmlLocator.role('button', { name: 'Disable zen mode' })
const alert = Locator.attr('role', 'alert')

describe('Settings › Zen mode', () => {
  it.effect('claims neither on nor off before the server answers, then offers the one way that applies', () =>
    Effect.gen(function* () {
      const s = yield* HtmlScene.make(zenModeComponent, {})
      s.expect(Locator.attr('data-zen-mode', 'unknown')).toExist().expect(turnOn).toBeAbsent().expect(turnOff).toBeAbsent()
      s.subscription('active', ZenModeMessage.Loaded({ active: false }))
      s.expect(turnOn).toExist().expect(turnOff).toBeAbsent()
      s.subscription('active', ZenModeMessage.Loaded({ active: true }))
      s.expect(turnOff).toExist().expect(turnOn).toBeAbsent()
    }),
  )

  it.effect('one press turns zen on, and a refusal says why and keeps the button', () =>
    Effect.gen(function* () {
      const s = yield* HtmlScene.make(zenModeComponent, {})
      s.subscription('active', ZenModeMessage.Loaded({ active: false }))
        .click(turnOn)
        .expectExact(TurnOnZen.make())
        .resolve(TurnOnZen, ZenModeMessage.Failed({ message: 'the file cannot be written' }))
        .expect(alert)
        .toHaveText('the file cannot be written')
        .click(turnOn)
        .expectExact(TurnOnZen.make())
        .resolve(TurnOnZen, ZenModeMessage.Loaded({ active: true }))
        .expect(alert)
        .toBeAbsent()
        .expect(turnOff)
        .toExist()
    }),
  )

  it.effect('Disable previews first, Cancel writes nothing, and only the dialog confirmation leaves', () =>
    Effect.gen(function* () {
      const s = yield* HtmlScene.make(zenModeComponent, {})
      s.subscription('active', ZenModeMessage.Loaded({ active: true }))
        .click(turnOff)
        .expectExact(PreviewLeave.make())
        .resolve(PreviewLeave, ZenModeMessage.Previewed({ result: preview }))
        .expectExact(AskLeave.make({ items }))
        .resolve(AskLeave, ZenModeMessage.Declined())
        .expect(turnOff)
        .toExist()
        .click(turnOff)
        .expectExact(PreviewLeave.make())
        .resolve(PreviewLeave, ZenModeMessage.Previewed({ result: preview }))
        .expectExact(AskLeave.make({ items }))
        .resolve(AskLeave, ZenModeMessage.LeaveConfirmed())
        .expectExact(LeaveZen.make())
        .resolve(LeaveZen, ZenModeMessage.Loaded({ active: false }))
        .expect(turnOn)
        .toExist()
    }),
  )

  it.effect('a second yes to put changes back leaves with restore restored', () =>
    Effect.gen(function* () {
      const s = yield* HtmlScene.make(zenModeComponent, {})
      s.subscription('active', ZenModeMessage.Loaded({ active: true }))
        .click(turnOff)
        .expectExact(PreviewLeave.make())
        .resolve(PreviewLeave, ZenModeMessage.Previewed({ result: changedPreview }))
        .expectExact(AskLeave.make({ items: changedPreview.items }))
        .resolve(AskLeave, ZenModeMessage.LeaveRestored())
        .expectExact(LeaveZen.make({ restore: 'restored' }))
        .resolve(LeaveZen, ZenModeMessage.Loaded({ active: false }))
        .expect(turnOn)
        .toExist()
    }),
  )

  it.effect('a failed preview says why and its next step under the button', () =>
    Effect.gen(function* () {
      const message = 'the record cannot be read — run notre presets catalog'
      const s = yield* HtmlScene.make(zenModeComponent, {})
      s.subscription('active', ZenModeMessage.Loaded({ active: true }))
        .click(turnOff)
        .expectExact(PreviewLeave.make())
        .resolve(PreviewLeave, ZenModeMessage.Failed({ message }))
        .expect(alert)
        .toHaveText(message)
        .expect(turnOff)
        .toExist()
    }),
  )

  it.effect('the preview runs presets.leave without confirm, and LeaveZen confirms the same operation', () =>
    Effect.gen(function* () {
      const { client, calls } = recording({ 'presets.leave': preview })
      const previewRun = yield* PreviewLeave.pipe(Effect.provide(PreviewLeave.layer), Effect.provideService(KernelClient, client))
      const answer = yield* call(previewRun({}))
      assert.deepStrictEqual(answer, ZenModeMessage.Previewed({ result: preview }))
      assert.deepStrictEqual(calls, [{ operation: 'presets.leave', input: { name: 'zen' } }], 'the preview never carries confirm')

      const plainClient = recording({ 'presets.leave': left })
      const plainRun = yield* LeaveZen.pipe(Effect.provide(LeaveZen.layer), Effect.provideService(KernelClient, plainClient.client))
      const plainAnswer = yield* call(plainRun({}))
      assert.deepStrictEqual(plainAnswer, ZenModeMessage.Loaded({ active: false }))
      assert.deepStrictEqual(plainClient.calls, [{ operation: 'presets.leave', input: { name: 'zen', confirm: true } }])

      const restoredClient = recording({ 'presets.leave': left })
      const restoredRun = yield* LeaveZen.pipe(Effect.provide(LeaveZen.layer), Effect.provideService(KernelClient, restoredClient.client))
      const restoredAnswer = yield* call(restoredRun({ restore: 'restored' }))
      assert.deepStrictEqual(restoredAnswer, ZenModeMessage.Loaded({ active: false }))
      assert.deepStrictEqual(restoredClient.calls, [{ operation: 'presets.leave', input: { name: 'zen', confirm: true, restore: 'restored' } }])
    }),
  )

  it.effect('asks presets.active about zen alone, and a refused read says so instead of guessing', () =>
    Effect.gen(function* () {
      const { client, calls } = recording({})
      const answer = yield* readActive.pipe(Effect.provideService(KernelClient, client))
      assert.deepStrictEqual(
        answer,
        ZenModeMessage.Failed({ message: 'Whether zen mode is on could not be read (the record cannot be read — run notre presets catalog).' }),
      )
      assert.deepStrictEqual(calls, [{ operation: 'presets.active', input: { name: 'zen' } }])
    }),
  )

  it.effect('a refused leave fails with the page words: why, then the next step', () =>
    Effect.gen(function* () {
      const { client } = recording({})
      const run = yield* LeaveZen.pipe(Effect.provide(LeaveZen.layer), Effect.provideService(KernelClient, client))
      const answer = yield* call(run({}))
      assert.deepStrictEqual(answer, ZenModeMessage.Failed({ message: 'the record cannot be read — run notre presets catalog' }))
    }),
  )

  it.effect('the dialog starts with the every-device sentence and lists every value going back with one confirm', () =>
    Effect.gen(function* () {
      const ask = yield* AskLeave.pipe(Effect.provide(AskLeave.layer), Effect.provide(PageDialog.layer))
      const fiber = yield* Effect.forkChild(call(ask({ items })), { startImmediately: true })
      const pending = yield* pendingDialog
      assert.strictEqual(pending.request.title, 'Disable zen mode?')
      assert.strictEqual(
        pending.request.body,
        'This changes every device that uses this server. You can turn zen mode back on here, in Settings.\n\nBack to how it was before zen mode:\n• web\n• reviews',
      )
      assert.deepInclude(pending.request.choices, { id: 'confirm', label: 'Disable', tone: 'primary' })
      yield* pageDialogs.answer({ id: pending.id, choice: 'confirm', by: 'human' })
      assert.deepStrictEqual(yield* Fiber.join(fiber), ZenModeMessage.LeaveConfirmed())
      assert.isUndefined(pageDialogs.pending(), 'no second question when nothing was edited')
    }).pipe(Effect.ensuring(pageDialogs.close())),
  )

  it.effect('the first question names changed keys, and the second question asks only then and puts them back on yes', () =>
    Effect.gen(function* () {
      const ask = yield* AskLeave.pipe(Effect.provide(AskLeave.layer), Effect.provide(PageDialog.layer))
      const fiber = yield* Effect.forkChild(call(ask({ items: changedPreview.items })), { startImmediately: true })
      const first = yield* pendingDialog
      assert.strictEqual(first.request.title, 'Disable zen mode?')
      assert.isTrue(textOf(first.request.body).startsWith('This changes every device that uses this server.'))
      assert.include(textOf(first.request.body), 'Back to how it was before zen mode:\n• web\n• threads')
      assert.include(textOf(first.request.body), 'You changed these since, they stay:\n• threads — listSort, listDisplay')
      yield* pageDialogs.answer({ id: first.id, choice: 'confirm', by: 'human' })
      const second = yield* pendingDialog
      assert.strictEqual(second.request.title, 'Put your changes back too?')
      assert.include(textOf(second.request.body), '• threads — listSort, listDisplay')
      assert.include(textOf(second.request.body), 'Cancel keeps them')
      assert.include(textOf(second.request.body), 'still turns zen mode off')
      assert.deepInclude(second.request.choices, { id: 'confirm', label: 'Put them back', tone: 'primary' })
      yield* pageDialogs.answer({ id: second.id, choice: 'confirm', by: 'human' })
      assert.deepStrictEqual(yield* Fiber.join(fiber), ZenModeMessage.LeaveRestored())
    }).pipe(Effect.ensuring(pageDialogs.close())),
  )

  it.effect('the second question no keeps the edits and still turns zen off', () =>
    Effect.gen(function* () {
      const ask = yield* AskLeave.pipe(Effect.provide(AskLeave.layer), Effect.provide(PageDialog.layer))
      const fiber = yield* Effect.forkChild(call(ask({ items: changedPreview.items })), { startImmediately: true })
      const first = yield* pendingDialog
      yield* pageDialogs.answer({ id: first.id, choice: 'confirm', by: 'human' })
      const second = yield* pendingDialog
      assert.strictEqual(second.request.title, 'Put your changes back too?')
      yield* pageDialogs.answer({ id: second.id, choice: 'cancel', by: 'human' })
      assert.deepStrictEqual(yield* Fiber.join(fiber), ZenModeMessage.LeaveConfirmed())
    }).pipe(Effect.ensuring(pageDialogs.close())),
  )

  it('the dialog keeps what stays apart from what goes back, with its reason and the keys changed since', () => {
    const kept: RevertedItem = { kind: 'plugin', id: 'checkpoints', outcome: 'kept', reason: 'already on' }
    const removed: RevertedItem = { kind: 'prompt', id: 'Tidy', outcome: 'removed', reason: null }
    assert.strictEqual(
      leaveWords([kept, restored('web'), removed, edited]),
      'Back to how it was before zen mode:\n• web\n• threads\n\nRemoved:\n• prompt Tidy\n\nStays as it is now:\n• checkpoints — already on\n\nYou changed these since, they stay:\n• threads — listSort, listDisplay',
    )
    assert.strictEqual(leaveWords([]), 'Nothing else changes.')
  })

  it('is a section of Settings, and says it changes every device', () => {
    assert.deepInclude(zenModeSettingsSection, {
      _tag: 'SettingsSection',
      plugin: 'plugin-manager',
      category: 'general',
      source: { _tag: 'Island', module: '@notrecode/plugin-manager/ui/zen-mode' },
    })
    assert.include(Presets.byName('zen')?.description ?? '', 'every device that uses this server')
  })
})
