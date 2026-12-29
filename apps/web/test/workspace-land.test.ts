// @vitest-environment happy-dom
import { HtmlScene } from '@effect/ui/html/testing'
import { Locator } from '@effect/ui/testing'
import { assert, describe, it } from '@effect/vitest'
import { IslandEvents } from '@notrecode/web-plugin'
import { landCommand } from '@notrecode/workspace/ui-metadata'
import { Load, Message, WorkspaceChipNoDeps } from '@notrecode/workspace/ui/workspace-chip'
import { Effect } from 'effect'

/**
 * The thread header's Land in the web app: one landing path. The palette's `page.workspace.land` runs `landing.enqueue`
 * for the focused thread, and the chip's Land hands the page the same operation with the question to ask first — the
 * page asks, runs it and says the outcome, so the answer outlives a chip the ⋯ menu unmounts (r6 round 4).
 */

const where = {
  name: 'thread-t1',
  base: 'main',
  ahead: 2,
  behind: 0,
  vcs: 'jj',
  revisions: [
    { changeId: 'k1', description: 'feat: the app is ready' },
    { changeId: 'k2', description: 'fix: the flaky test' },
  ],
}

const loaded = () => Message.Loaded({ thread: 't1', where })
const landButton = Locator.attr('data-land', '2')

describe('web: the header Land queues through landing.enqueue', () => {
  it.effect('page.workspace.land runs landing.enqueue for the focused thread', () =>
    Effect.sync(() => {
      assert.deepStrictEqual(landCommand.run, { _tag: 'Operation', operation: 'landing.enqueue', input: { source: 'thread', thread: '{threadId}' } })
    }),
  )

  it.effect('pressing Land hands the page the question and that one operation, and nothing else happens in the chip', () =>
    Effect.gen(function* () {
      const s = yield* HtmlScene.make(WorkspaceChipNoDeps, {})
      s.resolve(Load, loaded())
      s.click(landButton).emitted(
        IslandEvents.RunAsked({
          title: 'Land 2 revisions into main?',
          body: "feat: the app is ready\nfix: the flaky test\n\nFrom this thread's own workspace (jj). Queues it for main: rebased, checked, then landed.",
          confirm: 'Land',
          operation: 'landing.enqueue',
          input: { source: 'thread', thread: 't1' },
        }),
      )
      // The chip keeps its Land: it neither moves nor reports, since the page owns both.
      s.expect(landButton).toExist()
      s.expect(Locator.attr('data-land-notice')).toBeAbsent()
      s.expect(Locator.attr('data-land-error')).toBeAbsent()
    }),
  )
})
