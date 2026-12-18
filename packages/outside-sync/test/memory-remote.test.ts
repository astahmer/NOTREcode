import { assert, describe, it } from '@effect/vitest'
import { SyncReconcile } from '@notrecode/outside-sync/reconcile'
import { makeMemoryRemote } from '@notrecode/outside-sync/testing'
import { Effect, Option } from 'effect'

/**
 * The in-memory remote a consumer's tests drive instead of a tracker, and the dispatch check every adapter runs before a
 * write: only the fields the frozen patch writes are compared with its expected base, so an unrelated remote edit
 * (an assignee) never turns a title push into a proposal.
 */

describe('makeMemoryRemote', () => {
  it.effect('a create whose answer was lost exists once, found again by its client id; a second send is refused', () =>
    Effect.gen(function* () {
      const remote = yield* makeMemoryRemote()
      yield* remote.loseNextAnswer
      const lost = yield* Effect.flip(remote.write({ op: 'create', remoteId: null, idempotencyKey: 'k1', patch: { title: 'Ship it' } }))
      assert.strictEqual(lost._tag, 'SyncRemoteLost')
      const found = yield* remote.read({ remoteId: 'k1' })
      assert.deepStrictEqual(
        Option.map(found, entity => entity.fields),
        Option.some({ title: 'Ship it' }),
      )
      const again = yield* Effect.flip(remote.write({ op: 'create', remoteId: null, idempotencyKey: 'k1', patch: { title: 'Ship it' } }))
      assert.strictEqual(again._tag, 'SyncRemoteDuplicate')
      assert.strictEqual((yield* remote.pull({ cursor: null })).items.length, 1)
    }),
  )

  it.effect('pull pages by cursor and says when the pass is complete', () =>
    Effect.gen(function* () {
      const remote = yield* makeMemoryRemote({ pageSize: 2 })
      yield* Effect.forEach(['a', 'b', 'c'], key => remote.write({ op: 'create', remoteId: null, idempotencyKey: key, patch: { title: key } }))
      const first = yield* remote.pull({ cursor: null })
      const second = yield* remote.pull({ cursor: first.cursor })
      assert.deepStrictEqual([first.items.length, first.complete, second.items.length, second.complete], [2, false, 1, true])
    }),
  )
})

describe('SyncReconcile.conflicts', () => {
  const intent = { patch: { title: 'Mine' }, expectedBase: { title: 'Ship it' } }

  it('an unrelated remote edit is no conflict', () => {
    assert.deepStrictEqual(SyncReconcile.conflicts({ ...intent, current: { title: 'Ship it', assignee: 'ana' } }), [])
  })

  it('a remote edit to a patched field is a conflict naming the field and both values', () => {
    assert.deepStrictEqual(SyncReconcile.conflicts({ ...intent, current: { title: 'Theirs', assignee: null } }), [
      { field: 'title', expected: 'Ship it', current: 'Theirs' },
    ])
  })
})
