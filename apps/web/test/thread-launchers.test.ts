import { assert, describe, it } from '@effect/vitest'
import { Schema } from 'effect'
import { UiContribution } from '@notrecode/runtime-contracts/ui-contribution'
import { reviewPanel } from '@notrecode/reviews/ui-metadata'
import { vcsHistoryPanel } from '@notrecode/workspace/ui-metadata'
import { threadLaunchers } from '@notrecode/web-plugin/thread-launchers'

/**
 * Owner 2026-12-07: the thread header's right edge is the home of that thread's panels (VS Code's editor title actions,
 * the council's round 1): each view a plugin declares `threadLauncher` is an icon there, opening the view on that thread.
 */
describe('the thread header’s panel icons', () => {
  it('lists the kinds that declare threadLauncher, in title order, and says which are open for this thread', () => {
    const kinds = [
      { id: 'vcs-history', title: 'VCS graph', icon: 'graph', threadLauncher: true },
      { id: 'review', title: 'Review', icon: 'diff', params: ['threadId'], threadLauncher: true },
      { id: 'usage', title: 'Usage', icon: 'chart' },
    ]
    const panels = { p1: { kind: 'review', params: { threadId: 't1' } }, p2: { kind: 'vcs-history', params: { threadId: 't2' } } }
    assert.deepStrictEqual(threadLaunchers({ kinds, panels, threadId: 't1', focusedThreadId: 't1' }), [
      { kind: 'review', title: 'Review', icon: 'diff', open: true, command: { id: 'page.panel.open', input: { kind: 'review', params: { threadId: 't1' } } } },
      {
        kind: 'vcs-history',
        title: 'VCS graph',
        icon: 'graph',
        open: false,
        command: { id: 'page.panel.open', input: { kind: 'vcs-history', params: { threadId: 't1' } } },
      },
    ])
    assert.deepStrictEqual(threadLaunchers({ kinds, panels, threadId: '', focusedThreadId: '' }), [], 'a new thread has no panels of its own yet')
  })

  it('counts a panel that follows focus as open for the focused thread only', () => {
    const kinds = [
      { id: 'vcs-history', title: 'VCS graph', threadLauncher: true },
      { id: 'review', title: 'Review', params: ['threadId'], threadLauncher: true },
    ]
    const panels = { p1: { kind: 'vcs-history', params: {} }, p2: { kind: 'review', params: {} } }
    const open = (threadId: string, focusedThreadId: string) =>
      threadLaunchers({ kinds, panels, threadId, focusedThreadId }).map(launcher => `${launcher.kind}:${launcher.open}`)
    assert.deepStrictEqual(open('t1', 't1'), ['review:false', 'vcs-history:true'], 'a Review with no thread shows nothing, so it is not open')
    assert.deepStrictEqual(open('t2', 't1'), ['review:false', 'vcs-history:false'], 'a split thread that is not focused')
  })

  it('is declared by the Review and the VCS graph views, and decodes as part of the contract', () => {
    assert.isTrue(reviewPanel.threadLauncher)
    assert.isTrue(vcsHistoryPanel.threadLauncher)
    assert.strictEqual(Schema.decodeUnknownResult(UiContribution)(reviewPanel)._tag, 'Success')
    assert.strictEqual(Schema.decodeUnknownResult(UiContribution)(vcsHistoryPanel)._tag, 'Success')
  })
})
