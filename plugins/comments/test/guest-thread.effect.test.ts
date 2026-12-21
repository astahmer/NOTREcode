// @vitest-environment happy-dom
import { HtmlScene } from '@effect/ui/html/testing'
import { Locator } from '@effect/ui/testing'
import { assert, describe, it } from '@effect/vitest'
import { OperationDenied } from '@notrecode/kernel/errors'
import { Effect, Option } from 'effect'
import { viewer } from '@notrecode/web-plugin/viewer'
import { unlessNotExposed } from '@notrecode/web-plugin/unless-not-exposed'
import { commentBar } from '@notrecode/comments/ui-metadata'
import { resolveSlot } from '@notrecode/runtime-contracts/slot-order'
import { slotWhenHolds } from '@notrecode/runtime-contracts/slot-when'
import { threadCoreItems } from '@notrecode/threads/web/thread-regions'
import { ThreadAccess } from '@notrecode/threads/web/thread-rights'
import { RunControl } from '@notrecode/runs/web/run-control-component'
import { type RunControlFacts, runControlChannels } from '@notrecode/web-plugin/run-control'
import { beforeAll } from 'vitest'
import { registerCoreToolViews } from './core-tool-views.ts'

beforeAll(registerCoreToolViews)

/**
 * Multiplayer M4, a guest's thread (research/multiplayer-web-2026-12-06.md): the page offers only what the person
 * may do. A viewer's page reads its invitation's rights, so it is never handed an Approve the server refuses, and a read
 * its credential may not make draws nothing instead of a red "not exposed" line.
 */

const parked: RunControlFacts = {
  scope: '',
  state: 'waitingApproval',
  reason: '',
  pendingApproval: { key: 'approval-1', reason: 'fs.write is not in the allow list' },
  pendingWait: null,
  decided: null,
  call: {
    tool: 'Fs write',
    summary: 'path notes.txt · content plan',
    target: 'notes.txt',
    operation: 'fs.write',
    input: { path: 'notes.txt', content: 'plan' },
  },
  answering: false,
  error: '',
  mayDecide: true,
  runId: '',
  threadId: '',
  asksQuestion: false,
  question: null,
}

describe('a guest thread offers only what the person may do', () => {
  it('reads the rights threads.access names, and unknown rights refuse nothing', () => {
    const viewer = ThreadAccess.rightsOf({ thread: 't1', rights: ['read'], enforced: false })
    assert.deepStrictEqual(viewer, ['read'])
    assert.isFalse(ThreadAccess.may(viewer, 'queue'))
    assert.isFalse(ThreadAccess.may(viewer, 'approve'))
    assert.isTrue(ThreadAccess.may(['read', 'queue', 'steer'], 'queue'))
    assert.isNull(ThreadAccess.rightsOf('not an access answer'))
    assert.isTrue(ThreadAccess.may(null, 'approve'), 'a server without members refuses nothing on the page')
  })

  // M8: the composer's place follows the rights: the card for a sender, the Comment bar for a commenter, View only else.
  it("a commenter's composer is the Comment bar, a viewer's the View only line, a sender's the card", () => {
    assert.strictEqual(ThreadAccess.readerOf(['read', 'comment']), 'comment')
    assert.strictEqual(ThreadAccess.readerOf(['read']), 'view')
    assert.strictEqual(ThreadAccess.readerOf(['read', 'comment', 'queue']), '')
    assert.strictEqual(ThreadAccess.readerOf(null), '', 'unknown rights draw the card: the server decides')
    const composer = (reader: string) =>
      resolveSlot(
        [...threadCoreItems, commentBar].filter(
          item => item.slot === 'thread.composer' && slotWhenHolds({ when: item.when, params: { threadId: 't1', reader } }),
        ),
      ).ordered.map(item => item.id)
    assert.deepStrictEqual(composer('comment'), ['core:notices', 'core:composer', 'comments.bar'])
    assert.deepStrictEqual(composer('view'), ['core:notices', 'core:composer', 'core:reader'])
    assert.deepStrictEqual(composer(''), ['core:notices', 'core:composer', 'core:reader'])
  })

  // M8: the `@guest` ceiling never holds threads.create, so a guest's page offers no New thread, palette row or `+`.
  it('an invitation guest is told apart by its participant, and may not start threads', () => {
    try {
      assert.isFalse(viewer.guest(), 'unknown: an owner page until the transport answers')
      viewer.participant = Option.some('local')
      assert.isFalse(viewer.guest())
      viewer.participant = Option.some('guest:inv_a:1')
      assert.isTrue(viewer.guest())
    } finally {
      viewer.participant = Option.none()
    }
  })

  it('a read the credential may not make is quiet; any other failure is said', () => {
    const refused = new OperationDenied({
      operationId: 'agent.queue.list',
      by: 'transport',
      reason: 'agent.queue.list is not exposed by this server',
      hint: '',
    })
    assert.strictEqual(unlessNotExposed(refused, { quiet: 'nothing', failed: said => `said ${said}` }), 'nothing')
    const broken = new OperationDenied({ operationId: 'agent.queue.list', by: 'guard', reason: 'storage is locked', hint: 'retry' })
    assert.include(unlessNotExposed(broken, { quiet: 'nothing', failed: said => `said ${said}` }), 'storage is locked')
  })

  it.effect('a person who may not decide sees the parked call wait, with no Approve or Reject', () =>
    Effect.gen(function* () {
      runControlChannels.of('guest-viewer').publish({ ...parked, mayDecide: false })
      const s = yield* HtmlScene.make(RunControl, { panel: 'guest-viewer' })
      s.expect(Locator.attr('id', 'approval-title')).toHaveText('Write a file')
      s.expect(Locator.attr('id', 'approve')).toBeAbsent()
      s.expect(Locator.attr('id', 'reject')).toBeAbsent()
      s.expect(Locator.attr('id', 'approval-waiting')).toHaveAttribute('role', 'status')
      s.expect(Locator.attr('id', 'approval-waiting')).toHaveText('Waiting for approval')
    }),
  )

  // D22: a call's arguments may hold a secret (a token in a curl, a password in a script); only a decider needs them.
  it.effect('a person who may not decide reads the arguments redacted, and why', () =>
    Effect.gen(function* () {
      const secret = 'curl -H "Authorization: Bearer sk-live-123"\nline 2\nline 3\nline 4'
      runControlChannels
        .of('guest-redacted')
        .publish({ ...parked, call: { tool: 'Shell run', summary: secret, operation: 'shell.run', input: { command: secret } }, mayDecide: false })
      const s = yield* HtmlScene.make(RunControl, { panel: 'guest-redacted' })
      s.expect(Locator.attr('id', 'approval-title')).toHaveText('Run a command')
      s.expect(Locator.attr('id', 'approval-preview')).toBeAbsent()
      s.expect(Locator.attr('id', 'approval-args')).toHaveText('[redacted:arguments]')
      s.expect(Locator.attr('id', 'approval-args-hidden')).toHaveText('Arguments hidden — you can’t approve this')
      s.expect(Locator.attr('id', 'approval-more')).toBeAbsent()
      assert.notInclude(document.body.textContent ?? '', 'sk-live-123')
    }),
  )

  it.effect('a viewer who joined after the call was asked reads the tool from the wait, its arguments redacted', () =>
    Effect.gen(function* () {
      const request = { tool: 'fs.write', agent: 'default', cwd: '/work/app', digest: 'd-1' }
      runControlChannels
        .of('guest-late')
        .publish({ ...parked, call: null, pendingApproval: { key: 'approval-1', reason: 'asks first', request }, mayDecide: false })
      const s = yield* HtmlScene.make(RunControl, { panel: 'guest-late' })
      s.expect(Locator.attr('id', 'approval-title')).toHaveText('Write a file')
      s.expect(Locator.attr('id', 'approval-args')).toHaveText('[redacted:arguments]')
      s.expect(Locator.attr('id', 'approval-where')).toHaveText('default · /work/app')
    }),
  )

  it.effect('a person who may decide reads the arguments as the agent wrote them', () =>
    Effect.gen(function* () {
      runControlChannels.of('guest-approver').publish({ ...parked, mayDecide: true })
      const s = yield* HtmlScene.make(RunControl, { panel: 'guest-approver' })
      s.expect(Locator.attr('id', 'approval-title')).toHaveText('Write notes.txt')
      s.expect(Locator.attr('id', 'approval-preview')).toHaveText('+plan')
      s.expect(Locator.attr('id', 'approval-args-hidden')).toBeAbsent()
    }),
  )
})
