// @vitest-environment happy-dom
import { assert, describe, it } from '@effect/vitest'
import { Effect, Fiber } from 'effect'
import { pageDialogs } from '@notrecode/web-plugin/dialog'
import { pageActions } from '../src/web/shell-actions.ts'
import { ShellMessage, type ShellModel } from '../src/web/shell/shell-model.ts'
import { WebOverlays, webPlaceOf, webUiSnapshot } from '../src/web/ui-control/snapshot.ts'
import { appeared } from './fixtures/appeared.ts'
import { bootShell, until } from './fixtures/shell-root.ts'

/**
 * The page dialog (DSH's confirm, plans/work/web-thread-ux.md slice 7): a question asked through `PageDialog` shows in
 * the shell's lazy frame and as overlay `dialog` in the snapshot, a person settles it with page.dialog.answer or a
 * click, an agent's page.dialog.choose is refused on a question only a person may answer, and a second question while
 * one is open is refused at once.
 */

const place = webPlaceOf('http://127.0.0.1:7340/')

const run = (name: string, model: ShellModel, input: { readonly id: string; readonly choice: string }) => {
  const action = pageActions().find(candidate => candidate.name === name)
  if (action === undefined) throw new Error(`${name} is not a page command`)
  return action.run({ m: ShellMessage, model, correlationId: '', input })
}

const purgeQuestion = { plugin: 'threads', title: 'Purge “Old” for good?', body: 'There is no Undo.', confirmLabel: 'Purge for good', tone: 'danger' } as const

describe('the page dialog', () => {
  it.live('shows the question as overlay `dialog`, refuses an agent on a person’s question, and settles on the person’s answer', () =>
    Effect.gen(function* () {
      const page = yield* bootShell()
      const asked = yield* Effect.forkChild(pageDialogs.confirm(purgeQuestion))
      yield* appeared(page.element, '#page-dialog', /Purge “Old” for good\?There is no Undo\.CancelPurge for good/u)
      const open = page.model().dialog
      assert.isNotNull(open, 'the Model holds the question')
      if (open === null) return
      const snapshot = webUiSnapshot(page.model(), place, 1)
      assert.strictEqual(snapshot.overlays[0]?.id, WebOverlays.dialog, 'the question is the top overlay')
      assert.deepStrictEqual(
        snapshot.items.filter(item => item.list.startsWith('dialog')).map(item => `${item.list}:${item.id}`),
        [`dialog:${open.id}`, 'dialog.choices:confirm', 'dialog.choices:cancel'],
      )

      // An agent cannot settle a question only a person may answer: refused with the host's code, and it stays open.
      const refused = run('dialog.choose', page.model(), { id: open.id, choice: 'confirm' })
      assert.isString(refused)
      assert.match(String(refused), /^authority:/u)
      assert.match(String(run('dialog.answer', page.model(), { id: 'dialog-0', choice: 'confirm' })), /^unknown-dialog:/u)
      assert.match(String(run('dialog.answer', page.model(), { id: open.id, choice: 'delete' })), /^invalid-choice:/u)
      assert.isNotNull(pageDialogs.pending(), 'still open after the refusals')

      // A second question while this one stands is refused at once, naming the one to settle first.
      const second = yield* Effect.flip(pageDialogs.confirm({ ...purgeQuestion, title: 'Another?' }))
      assert.strictEqual(second._tag, 'DialogBusy')

      // A person's answer settles it: the asker resumes with `true`, and the overlay is gone from the snapshot.
      const answered = run('dialog.answer', page.model(), { id: open.id, choice: 'confirm' })
      assert.isArray(answered)
      if (typeof answered === 'string') return
      for (const message of answered) page.root.send(message)
      assert.isTrue(yield* Fiber.join(asked))
      yield* until(page.element, () => page.model().dialog === null)
      assert.notInclude(
        webUiSnapshot(page.model(), place, 2).overlays.map(overlay => overlay.id),
        WebOverlays.dialog,
      )
    }).pipe(Effect.scoped),
  )

  it.live('Cancel, and a dialog the page closes, answer `false`', () =>
    Effect.gen(function* () {
      const page = yield* bootShell()
      const first = yield* Effect.forkChild(pageDialogs.confirm(purgeQuestion))
      const cancel = yield* appeared(page.element, '#page-dialog-cancel')
      if (cancel instanceof HTMLElement) cancel.click()
      assert.isFalse(yield* Fiber.join(first), 'Cancel is a no')

      const second = yield* Effect.forkChild(pageDialogs.confirm(purgeQuestion))
      // The forked ask opens on its next turn: wait for the frame the shell draws for it, on the DOM, never a yield loop
      // (`phone-more-sheet.effect.test.ts` lost the render it waited for to one).
      yield* until(page.element, () => pageDialogs.pending() !== undefined && page.model().dialog !== null)
      // The surface going away settles it as a no too, and the frame closes (Escape is the browser test's).
      yield* pageDialogs.close()
      assert.isFalse(yield* Fiber.join(second), 'a closed dialog is a no')
      yield* until(page.element, () => page.model().dialog === null)
    }).pipe(Effect.scoped),
  )

  it.live('a destructive question is an alert dialog, any other a plain one', () =>
    Effect.gen(function* () {
      const page = yield* bootShell()
      const danger = yield* Effect.forkChild(pageDialogs.confirm(purgeQuestion))
      const alert = yield* appeared(page.element, '#page-dialog-frame')
      assert.strictEqual(alert.getAttribute('role'), 'alertdialog', 'a Purge for good asks as an alert dialog')
      yield* pageDialogs.close()
      yield* Fiber.join(danger)
      const plain = yield* Effect.forkChild(
        pageDialogs.confirm({ ...purgeQuestion, title: 'Revert to the previous version?', confirmLabel: 'Revert', tone: 'primary' }),
      )
      // A plain dialog is the native `<dialog>`'s own role: no alertdialog on it.
      yield* until(page.element, () => {
        const frame = page.element.querySelector('#page-dialog-frame')
        return frame !== null && pageDialogs.pending() !== undefined && frame.getAttribute('role') !== 'alertdialog'
      })
      yield* pageDialogs.close()
      assert.isFalse(yield* Fiber.join(plain))
    }).pipe(Effect.scoped),
  )
})
