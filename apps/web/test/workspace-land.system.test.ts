// @vitest-environment happy-dom
import { HtmlScene } from '@effect/ui/html/testing'
import { Locator } from '@effect/ui/testing'
import { assert, describe, it } from '@effect/vitest'
import { landCommand } from '@notrecode/workspace/ui-metadata'
import { AskConfirm, Land, Load, Message, WorkspaceChipNoDeps } from '@notrecode/workspace/ui/workspace-chip'
import { Effect } from 'effect'

/**
 * The thread header's Land on the effect UI: it asks first, then queues the thread through `landing.enqueue`, and draws
 * what enqueue answered — the queued entry or the refusal — with no helper text. The palette's `page.workspace.land`
 * runs the same operation for the focused thread.
 */

const where = {
  name: 'thread-t1',
  base: 'main',
  ahead: 2,
  vcs: 'jj',
  revisions: [
    { changeId: 'k1', description: 'feat: the app is ready' },
    { changeId: 'k2', description: 'fix: the flaky test' },
  ],
}

const loaded = () => Message.Loaded({ thread: 't1', where })
const landButton = Locator.attr('data-land', '2')
const landAsk = AskConfirm.make({
  title: 'Land 2 revisions into main?',
  body: "feat: the app is ready\nfix: the flaky test\n\nFrom this thread's own workspace (jj). Queues it for main: rebased, checked, then landed.",
  confirmLabel: 'Land',
})

describe('web: the header Land queues through landing.enqueue', () => {
  it.effect('page.workspace.land runs landing.enqueue for the focused thread', () =>
    Effect.sync(() => {
      assert.deepStrictEqual(landCommand.run, { _tag: 'Operation', operation: 'landing.enqueue', input: { source: 'thread', thread: '{threadId}' } })
    }),
  )

  it.effect('pressing Land asks, the confirmation queues, and the chip shows the queued entry enqueue answered', () =>
    Effect.gen(function* () {
      const s = yield* HtmlScene.make(WorkspaceChipNoDeps, {})
      s.resolve(Load, loaded())
      s.click(landButton).expectExact(landAsk)
      s.resolve(AskConfirm, Message.Confirmed()).expectExact(Land.make({ thread: 't1' }))
      s.resolve(Land, Message.Queued({ status: 'queued' })).expectExact(Load.make())
      s.resolve(Load, loaded())
      s.expect(Locator.attr('data-land-notice', '')).toHaveText('Queued')
      s.expect(Locator.attr('data-land-error', '')).toBeAbsent()
    }),
  )

  it.effect('a refusal is what the chip shows, and the button stays for a retry', () =>
    Effect.gen(function* () {
      const s = yield* HtmlScene.make(WorkspaceChipNoDeps, {})
      s.resolve(Load, loaded())
      s.click(landButton).expectExact(landAsk)
      s.resolve(AskConfirm, Message.Confirmed()).expectExact(Land.make({ thread: 't1' }))
      s.resolve(Land, Message.Failed({ message: 'The landing queue is not configured.' })).expectNone()
      s.expect(Locator.attr('data-land-error', '')).toHaveText('The landing queue is not configured.')
      s.expect(landButton).toExist()
      s.expect(landButton).toHaveAttribute('aria-busy', 'false')
    }),
  )
})
