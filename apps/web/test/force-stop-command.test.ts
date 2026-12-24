// @vitest-environment happy-dom
import { assert, describe, it } from '@effect/vitest'
import { ThreadPanelMessage, ThreadPanelPart } from '@notrecode/threads/web/thread-panel-part'
import { ThreadViewMessage, type ThreadViewModel, ThreadViewPart } from '@notrecode/threads/web/thread-view-part'
import { Effect } from 'effect'
import { ShellMessage } from '../src/web/shell/shell-model.ts'
import { loadShellActions } from '../src/web/views/palette.ts'
import { bootModel } from './fixtures/shell-root.ts'

/** `page.run.forcestop`: the page command for the Force stop the composer offers on a turn that ran on past Stop. */

const running: ThreadViewModel = { ...ThreadViewPart.init().model, threadId: 't1', runId: 'run-1', busy: true }

describe('page.run.forcestop', () => {
  it.effect('page.run.forcestop sends the Force stop the seat offers, and refuses a turn that did not run on past Stop', () =>
    Effect.gen(function* () {
      const action = (yield* loadShellActions)().find(each => each.name === 'run.forcestop')
      if (action === undefined) return assert.fail('page.run.forcestop is declared')
      const panel = ThreadPanelPart.init().model
      const call = (stopping: ThreadViewModel['stopping']) => {
        const tab = { ...panel, threadView: { ...running, stopping }, runControl: { ...panel.runControl, runId: 'run-1' } }
        return action.run({ m: ShellMessage, model: { ...bootModel(), currentPanel: 'p1', threads: { p1: tab } }, correlationId: '', input: {} })
      }
      assert.isString(call(null))
      assert.isString(call({ runId: 'run-1', force: false, also: null }))
      assert.deepStrictEqual(call({ runId: 'run-1', force: true, also: null }), [
        ShellMessage.GotThreadsMessage({ key: 'p1', message: ThreadPanelMessage.GotThreadViewMessage({ message: ThreadViewMessage.ForceStop() }) }),
      ])
    }),
  )
})
