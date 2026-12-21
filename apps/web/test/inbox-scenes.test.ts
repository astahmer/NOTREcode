import { assert, describe, it } from '@effect/vitest'
import { InboxActions, inboxAct, InboxItem, inboxList } from '@notrecode/inbox/contracts'
import { Effect, Exit, Option, Schema } from 'effect'
import scenes from '../../../plugins/inbox/ui/scenes.ts'
import { SceneIndex } from '@notrecode/web-testing/scenes/discovery'
import { SceneKernel } from '@notrecode/web-testing/scenes/kernel'

/**
 * The Inbox from its scenes (`plugins/inbox/ui/scenes.ts`, plans/sandbox.md chunk A): the rows the Notifications island
 * renders, decoded through `inbox.list`'s own output Schema by the scene's fake kernel — the same fixtures the browser
 * showcase and the screenshot runner draw.
 *
 * The row that matters most is `web-app`'s sign-in request: a browser asking to be let in is the one notification that
 * carries Approve and Deny. This test proves the row offers them through `InboxActions`, the function the island's own
 * buttons call, and that a scene answers only the read it declares.
 */

/** The scenes the reads use, as the declaration holds them. */
const fixtureScene = (id: string) => {
  const found = scenes.scenes.find(each => each.id === id)
  assert.isDefined(found, `scene ${id} is declared`)
  return found
}

const kernelFor = (id: string) => Effect.runSync(SceneKernel.make({ scene: id, fixtures: fixtureScene(id).fixtures }))

const listInput: typeof inboxList.input.Type = { limit: 50 }
const actInput: typeof inboxAct.input.Type = { id: 'inbox-web-access', eventId: 'web.access-request:access_7c1n', action: 'approve' }

/** The rows a scene shows, decoded through the operation's own Schema: a drifted fixture fails here, not in a capture. */
const rowsOf = (scene: string): ReadonlyArray<InboxItem> =>
  Schema.decodeUnknownSync(Schema.Struct({ items: Schema.Array(InboxItem) }))(Effect.runSync(kernelFor(scene).client.invoke(inboxList, listInput))).items

/** The failure a faked call ended with, whatever kind of failure it is: the kernel resolves it, the scene refuses it. */
const failureOf = <A, E>(effect: Effect.Effect<A, E>): E => Option.getOrThrow(Exit.findErrorOption(Effect.runSync(Effect.exit(effect))))

describe('the Inbox from its scenes', () => {
  it('declares the entry states plus a phone viewport, each named for the plugin that owns it', () => {
    assert.deepStrictEqual(
      scenes.scenes.map(each => `${each.id} ${each.state} ${each.viewport}`),
      [
        'inbox-empty empty desktop',
        'inbox-loading loading desktop',
        'inbox-error error desktop',
        'inbox-populated populated desktop',
        'inbox-phone phone phone',
        'inbox-email-populated populated desktop',
        'inbox-email-phone phone phone',
      ],
    )
    assert.deepStrictEqual(SceneIndex.ids([{ file: 'plugins/inbox/ui/scenes.ts', scenes }]), [
      'inbox-email-phone',
      'inbox-email-populated',
      'inbox-empty',
      'inbox-error',
      'inbox-loading',
      'inbox-phone',
      'inbox-populated',
    ])
  })

  it('answers inbox.list with one row per kind, and only the sign-in request offers a one-click decision', () => {
    const rows = rowsOf('inbox-populated')
    assert.deepStrictEqual(
      rows.map(row => `${row.kind} ${row.needsYou}`),
      ['needsApproval true', 'failed false', 'mentioned false', 'finished false', 'notification false'],
    )
    assert.deepStrictEqual(
      rows.map(row => InboxActions.oneClick(row, 1_766_000_000_000).map(action => `${action.id} ${action.label} ${action.style}`)),
      [['approve Approve primary', 'deny Deny danger'], [], [], [], []],
    )
    // The sign-in row's body is the published one: the two commands stay in the text; the island drops them beside buttons.
    assert.include(rows[0]?.body ?? '', 'Match code maple-otter.')
    assert.isNull(rows[0]?.resolvedAt)
  })

  it('one press sends inbox.act with the row, its event and the action InboxActions chose', () => {
    const signIn = rowsOf('inbox-populated')[0]
    assert.isDefined(signIn, 'the populated scene opens with the sign-in request')
    assert.deepStrictEqual(InboxActions.call(signIn, 'approve', 1_766_000_000_000), {
      id: 'inbox-web-access',
      eventId: 'web.access-request:access_7c1n',
      action: 'approve',
    })
    // An expired or resolved row offers nothing, so its call is undefined: the island reloads instead of deciding.
    assert.isUndefined(InboxActions.call({ ...signIn, resolvedAt: 1 }, 'approve', 1_766_000_000_000))
  })

  it('the error scene fails inbox.list with the message the island shows, and the empty scene answers no row', () => {
    assert.include(failureOf(kernelFor('inbox-error').client.invoke(inboxList, listInput)).message, 'database is locked')
    assert.deepStrictEqual(rowsOf('inbox-empty'), [])
  })

  it('a scene answers only what it declares: a decision is refused outside the fixture that names it', () => {
    const kernel = kernelFor('inbox-populated')
    const failure = failureOf(kernel.client.invoke(inboxAct, actInput))
    assert.include(failure.message, 'inbox.act has no answer in scene inbox-populated')
    assert.include(failure.hint ?? '', 'a scene never falls through to a live kernel')
    // Reading the rows first is the answer it does declare, so the read leaves nothing refused behind.
    assert.deepStrictEqual(
      kernel.refusedCalls().map(refusal => refusal.operation),
      ['inbox.act'],
    )
  })
})
