// @vitest-environment happy-dom
import { Component } from '@effect/ui'
import { createRegistry } from '@notrecode/docklayout/ui/body'
import { browserStore, LayoutStore } from '@notrecode/docklayout'
import { makeDialogHost } from '@notrecode/ui-control/dialog'
import { SceneKernel } from '@notrecode/web-testing/scenes/kernel'
import { askedOperationOf } from '@notrecode/web-plugin/asked-operations'
import { toasts } from '@notrecode/web-plugin/toast'
import { assert, describe, it } from '@effect/vitest'
import { Effect, Layer, Option, Schema } from 'effect'
import { IslandEvents } from '@notrecode/web-plugin'
import { KernelClient } from '../src/web/kernel-client.ts'
import { pageActions } from '../src/web/shell-actions.ts'
import { type ShellBodyRequirements, ShellLayout } from '../src/web/shell/shell-layout.ts'
import { type RunAskedEvent, RunAskedEvent as RunAskedEventSchema, ShellMessage, type ShellModel } from '../src/web/shell/shell-model.ts'
import { ShellToast } from '../src/web/shell/shell-toast.ts'
import { makeShellActions, makeShellUpdate, shellCommands } from '../src/web/shell/shell-update.ts'

/**
 * The page's one toast (`#toast`, `shell-toast.ts`) and the question an island asks through it (`IslandEvents.RunAsked`).
 * The update and its Commands are the real ones, run over the scene kernel: the toast is what a plugin's notice becomes
 * wherever the page is — a phone with its drawer closed included — and a confirmed question finishes what it named even
 * when a second one is asked meanwhile.
 */

const store = Layer.succeed(LayoutStore, browserStore({ key: 'notrecode.layout.shell-toast-test', storage: globalThis.localStorage }))
const registry = createRegistry<ShellBodyRequirements>()
ShellLayout.registerKinds(registry)

const harness = Effect.gen(function* () {
  /** Every operation the page actually invoked: what an answer reaches the kernel with, and nothing else. */
  const calls: Array<string> = []
  const scene = yield* SceneKernel.make({
    scene: 'shell-toast',
    fixtures: [],
    // The one operation a question may name: `landing.enqueue` answers with its own queued line, no live kernel.
    call: operation => {
      calls.push(operation)

      return operation === 'landing.enqueue'
        ? { ok: true, output: { integration: null, entry: null, queueLength: null, workItems: [], warning: null } }
        : undefined
    },
  })
  const shellActions = makeShellActions(Effect.succeed(pageActions))
  const shell = makeShellUpdate({ registry, shellActions, dialogs: makeDialogHost() })
  const layer = shellCommands.pipe(Layer.provideMerge(Layer.mergeAll(store, Layer.succeed(KernelClient, KernelClient.of(scene.client)))))

  /** One Message and everything the update does with it: each Command's own Effect, and the Messages those produce. */
  const step = (model: ShellModel, message: ShellMessage) =>
    Effect.gen(function* () {
      let current = model
      const pending: Array<ShellMessage> = [message]
      for (const next of pending) {
        const applied = shell.update(current, next)
        current = applied.model
        for (const command of applied.commands) {
          if (command._tag !== 'Effect' || command.name === 'LoadContext') continue
          const produced = yield* Effect.provide(command.effect, layer)
          if (!Component.isNoop(produced)) pending.push(produced)
        }
      }

      return current
    })

  return { step, calls, booted: shell.init('').model }
})

/** What the page raised through `toasts.show` while `effect` ran: a raise is a side effect, not a Message. */
const raised = <A, E, R>(effect: Effect.Effect<A, E, R>) =>
  Effect.gen(function* () {
    const seen: Array<{ readonly message: string }> = []
    const off = toasts.subscribe(input => seen.push(input))
    const value = yield* effect.pipe(Effect.ensuring(Effect.sync(() => off())))

    return { seen, value }
  })

const asked = (over: Partial<RunAskedEvent> = {}): RunAskedEvent => ({
  _tag: 'RunAsked',
  title: 'Land 2 revisions into main?',
  body: 'From this thread’s own workspace (jj). Queues it for main: rebased, checked, then landed.',
  confirm: 'Land',
  operation: 'landing.enqueue',
  input: {},
  ...over,
})

describe('the page’s toast', () => {
  it('rises into the top layer above a sheet or a phone popover, not a tooltip or the toast itself', () => {
    const docWith = (selectors: ReadonlyArray<string>) => ({
      querySelector: (selector: string) => (selectors.includes(selector) ? document.createElement('div') : null),
    })
    assert.isFalse(ShellToast.aboveSheet(docWith([])))
    assert.isTrue(ShellToast.aboveSheet(docWith(['[data-part="context-sheet-layer"][popover]'])))
    assert.isFalse(ShellToast.aboveSheet(docWith([':root[data-phone-nav]'])))
    assert.isTrue(ShellToast.aboveSheet(docWith([':root[data-phone-nav]', ':popover-open:not([role="tooltip"]):not(#toast)'])))
    assert.isFalse(ShellToast.aboveSheet(docWith([':popover-open:not([role="tooltip"]):not(#toast)'])))
  })

  it.effect('is what anything raises, with the action it declared when it declares one, and its own time', () =>
    Effect.gen(function* () {
      const page = yield* harness
      const plain = yield* page.step(page.booted, ShellMessage.Toasted({ message: 'Link copied', action: null }))
      assert.deepStrictEqual(plain.toast, { id: 1, message: 'Link copied', action: null, held: false })

      const undoable = yield* page.step(
        plain,
        ShellMessage.Toasted({
          message: 'Archived “a”',
          action: { label: 'Undo', command: 'thread.unarchive', input: { threadIds: ['a'] } },
        }),
      )
      assert.deepStrictEqual(undoable.toast?.action, { label: 'Undo', command: 'thread.unarchive', input: { threadIds: ['a'] } })
      assert.strictEqual(undoable.toast?.id, 2, 'the next raise takes the corner, with its own number')

      // An older timer never takes a newer toast away, and a held one keeps its place.
      const stale = yield* page.step(undoable, ShellMessage.ToastExpired({ id: 1 }))
      assert.strictEqual(stale.toast?.id, 2)
      const held = yield* page.step(stale, ShellMessage.HeldToast())
      assert.strictEqual(held.toast?.held, true)
      const expiredWhileHeld = yield* page.step(held, ShellMessage.ToastExpired({ id: 2 }))
      assert.strictEqual(expiredWhileHeld.toast?.id, 2, 'a toast the pointer rests on stays (WCAG 2.2.1)')
      const released = yield* page.step(expiredWhileHeld, ShellMessage.ReleasedToast())
      assert.strictEqual(released.toast?.held, false)
      const gone = yield* page.step(released, ShellMessage.ToastExpired({ id: 2 }))
      assert.strictEqual(gone.toast, null)
      const dismissed = yield* page.step(yield* page.step(gone, ShellMessage.Toasted({ message: 'Link copied', action: null })), ShellMessage.DismissedToast())
      assert.strictEqual(dismissed.toast, null)
    }),
  )

  it.effect('runs the action it declared as a page command, and the page learns nothing else about it', () =>
    Effect.gen(function* () {
      const page = yield* harness
      const undoable = yield* page.step(
        page.booted,
        ShellMessage.Toasted({
          message: 'Archived “a”',
          action: { label: 'Undo', command: 'thread.unarchive', input: { threadIds: ['a'] } },
        }),
      )
      const ran = yield* page.step(undoable, ShellMessage.RanToastAction())
      assert.deepStrictEqual(ran.pageRun, { id: 'page.thread.unarchive', input: { threadIds: ['a'] } }, 'the declared command, as a palette row runs it')
      assert.strictEqual(ran.toast, null, 'pressing it takes the toast away')
      // A toast that declared nothing runs nothing: Dismiss is all it offers.
      const plain = yield* page.step(yield* page.step(ran, ShellMessage.Toasted({ message: 'Link copied', action: null })), ShellMessage.RanToastAction())
      assert.strictEqual(plain.toast?.message, 'Link copied')
      assert.strictEqual(plain.pageRun, ran.pageRun)
    }),
  )
})

// The reason the release reads its payload: a move from one of the toast's controls to another fires `focusout` first —
// it says the focus stayed `within` the toast — and then `focusin`. Taken as "the focus left", that first event would
// release a toast the person is still reading: its clock would start over, and a half-finished move could let it expire
// under them.
describe('a focus move between the toast’s controls', () => {
  it.effect('says nothing on its focusout, so the toast it holds neither restarts its time nor expires', () =>
    Effect.gen(function* () {
      const page = yield* harness
      const shown = yield* page.step(
        page.booted,
        ShellMessage.Toasted({ message: 'Archived “a”', action: { label: 'Undo', command: 'thread.unarchive', input: { threadIds: ['a'] } } }),
      )
      // What the two events of one move mean, in the order the browser fires them.
      assert.isUndefined(ShellToast.released({ within: true }), 'the focus stayed inside: nothing was released')
      const leaving = ShellToast.released({ within: false })
      assert.strictEqual(leaving?._tag, 'ReleasedToast', 'only a move off the toast releases it')
      // Applied as the page receives them, the toast the person is reading is the same one, held, and its timer cannot
      // take it away.
      let model = shown
      for (const message of [ShellMessage.HeldToast(), ShellMessage.HeldToast()]) model = yield* page.step(model, message)
      assert.strictEqual(model.toast?.id, shown.toast?.id, 'the same toast, never a new one')
      assert.strictEqual(model.toast?.held, true)
      model = yield* page.step(model, ShellMessage.ToastExpired({ id: shown.toast?.id ?? 0 }))
      assert.strictEqual(model.toast?.id, shown.toast?.id, 'resting on it keeps it, even when its time ran out')
      // Off the toast, its whole time comes back and its timer can end it.
      model = yield* page.step(model, ShellMessage.ReleasedToast())
      assert.strictEqual(model.toast?.held, false)
      model = yield* page.step(model, ShellMessage.ToastExpired({ id: shown.toast?.id ?? 0 }))
      assert.strictEqual(model.toast, null)
    }),
  )
})

describe('a question an island asks the page', () => {
  it.effect('is asked under its own number, and runs the declared operation once, only after the person confirmed', () =>
    Effect.gen(function* () {
      const page = yield* harness
      const open = yield* page.step(page.booted, ShellMessage.AskedFromIsland({ asked: asked() }))
      const question = open.asked
      if (question === null) return assert.fail('the page took the question')
      assert.strictEqual(question.id, 1)
      assert.strictEqual(question.title, 'Land 2 revisions into main?')

      // Cancel runs nothing and says nothing.
      const { seen: none, value: cancelled } = yield* raised(page.step(open, ShellMessage.AnsweredAsk({ asked: question, confirmed: false })))
      assert.lengthOf(none, 0)
      assert.strictEqual(cancelled.asked, null)
      assert.deepStrictEqual(page.calls, [], 'a question nobody answered ran nothing')

      const again = yield* page.step(cancelled, ShellMessage.AskedFromIsland({ asked: asked({ title: 'Land 3 changes into main?' }) }))
      const next = again.asked
      if (next === null) return assert.fail('the page took the second question')
      const { seen, value: answered } = yield* raised(page.step(again, ShellMessage.AnsweredAsk({ asked: next, confirmed: true })))
      assert.strictEqual(answered.asked, null, 'the question is settled')
      assert.deepStrictEqual(
        seen.map(input => input.message),
        ['Queued'],
        'the run said what it did, in the words of the plugin that declared the operation',
      )
      assert.deepStrictEqual(page.calls, ['landing.enqueue'], 'the answer invoked the declared operation, once')
    }),
  )

  // The whole reason the ask is closed: the page runs an operation with its own rights, so it must run only what a plugin
  // declared for a question. The event carries a name; a name no `./asked-operations` module declares runs nothing, and the
  // page says that instead of reaching the kernel.
  it.effect('runs nothing for an operation no plugin declared, and says so', () =>
    Effect.gen(function* () {
      const page = yield* harness
      // A real mutation, and one no plugin declared for a question: an island can name it, and the page does not run it.
      const open = yield* page.step(page.booted, ShellMessage.AskedFromIsland({ asked: asked({ operation: 'threads.delete', confirm: 'Purge' }) }))
      const question = open.asked
      if (question === null) return assert.fail('the page asked it')
      const { seen, value: answered } = yield* raised(page.step(open, ShellMessage.AnsweredAsk({ asked: question, confirmed: true })))
      assert.deepStrictEqual(page.calls, [], 'the answer reached no operation')
      assert.deepStrictEqual(
        seen.map(input => input.message),
        ['Nothing ran: no plugin declares that operation.'],
      )
      assert.strictEqual(answered.asked, null, 'the question is settled')
      // A name every object inherits is no declaration either.
      assert.strictEqual(askedOperationOf([{}], 'toString'), undefined)
      // The same event, as it arrives: the page's own shape keeps the name, and the closure is the table's, not a literal.
      assert.isTrue(
        Option.isSome(
          Schema.decodeUnknownOption(IslandEvents)({ _tag: 'RunAsked', title: 'Purge?', confirm: 'Purge', operation: 'threads.delete', input: {} }),
        ),
      )
      assert.isTrue(
        Option.isSome(
          Schema.decodeUnknownOption(RunAskedEventSchema)({ _tag: 'RunAsked', title: 'Purge?', confirm: 'Purge', operation: 'threads.delete', input: {} }),
        ),
      )
    }),
  )

  // The bug this replaces: the run lived in the subscription keyed on the open question, so a second question replaced
  // it and took the wait for the answer with it — after the person had already said yes.
  it.effect('finishes a confirmed run even when a second question arrives while it runs', () =>
    Effect.gen(function* () {
      const page = yield* harness
      const first = yield* page.step(page.booted, ShellMessage.AskedFromIsland({ asked: asked() }))
      // The person says yes; the run it names starts while the page takes another island's question.
      const question = first.asked
      assert.isNotNull(question)
      const second = yield* page.step(first, ShellMessage.AskedFromIsland({ asked: asked({ title: 'Land 3 revisions into main?' }) }))
      assert.strictEqual(second.asked?.id, 2, 'the second question is the one the dialog shows')

      const { seen, value: answered } = yield* raised(page.step(second, ShellMessage.AnsweredAsk({ asked: question, confirmed: true })))
      assert.deepStrictEqual(
        seen.map(input => input.message),
        ['Queued'],
        'the first answer’s run finished and said so',
      )
      assert.strictEqual(answered.asked?.id, 2, 'and it did not take the question that is still open with it')
    }),
  )
})
