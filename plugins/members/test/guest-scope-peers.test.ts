import { makeKernelWithBus } from '@notrecode/events-bus/testing'
import { assert, describe, it } from '@effect/vitest'
import { contribute } from '@notrecode/kernel/contribution'
import { type Invocation, withInvocation } from '@notrecode/kernel/invocation'
import { defineOperation } from '@notrecode/kernel/operation'
import { definePlugin } from '@notrecode/kernel/plugin'
import { threadsPlugin } from '@notrecode/threads'
import { Effect, Schema } from 'effect'
import { TestClock } from 'effect/testing'
// The real participants plugin, by path: a package dependency would link its store into members for one test.
import { participantsResolve, participantsSet } from '../../participants/src/contracts.ts'
import { makeParticipantsPlugin } from '../../participants/src/plugin.ts'
import { threadsShare, threadsUnshare } from '../src/contracts.ts'
import { makeMembersPlugin } from '../src/plugin.ts'
import { createThread, database, root, send } from './harness.ts'

/**
 * Multiplayer M54 (VISION §6 item 16): a person on another installation who co-edits or watches a thread this one shares
 * with them (M49's forwarded drafts and presence) is known here only by their installation key, a did. Their caret, their
 * typing and their face in Here now show on the guest's page like anyone else's, so a guest of that thread reads their
 * name; a did whose share is revoked or expired, or names another thread, reads as "Someone" as before. The federation
 * plugin's `shares.list` is stood in for by a fixture that answers the rows it would: members reads it by id.
 */

const as = (id: string): Invocation => ({ participant: { id, kind: 'human' }, scope: {}, correlationId: `corr-${id}` })
const vi = as('guest:inv_vi:1')

const self = 'z6MkhaXgBZDvotDkL5257faiztiGiC2QtKLGpbnnEGta2doK'
const bobDid = 'did:key:z6MkpTHR8VNsBxYAAWHut2Geadd9jSwuBV8xRoAnwWsdvktH'
const carolDid = 'did:key:z6MkjchhfUsD6mmvni8mCdXHw216Xrm9bQe2mBH1P5RDjVJG'
const daveDid = 'did:key:z6MknGc3ocHs3zdPiJbnaaqDi58NGb4pk1Sp9WxWufuXSdxf'
const eveDid = 'did:key:z6MkiTBz1ymuepAQ4HEHYSF1H8quG5GLVVQR3djdX3mDooWp'

const IssuedShare = Schema.Struct({
  capabilityId: Schema.String,
  resource: Schema.String,
  kind: Schema.String,
  name: Schema.String,
  grantee: Schema.String,
  operations: Schema.Array(Schema.String),
  grantedAt: Schema.Int,
  expiresAt: Schema.Int,
  revoked: Schema.Boolean,
})
type IssuedShare = typeof IssuedShare.Type

const sharesList = defineOperation({
  id: 'shares.list',
  kind: 'query',
  input: Schema.Struct({ kind: Schema.optionalKey(Schema.String) }),
  output: Schema.Array(IssuedShare),
})

const issuing = (rows: () => ReadonlyArray<IssuedShare>) =>
  definePlugin({
    id: 'fixture-shares',
    version: '1.0.0',
    operations: [sharesList],
    setup: Effect.succeed([
      contribute(sharesList).impl({
        name: 'fixture',
        run: input => Effect.sync(() => rows().filter(row => input.kind === undefined || row.kind === input.kind)),
      }),
    ]),
  })

/** The test clock's time while the guest asks: Eve's share ran out before it, everyone else's lasts past it. */
const now = 1_800_000_000_000

const setup = Effect.gen(function* () {
  yield* TestClock.setTime(now)
  let rows: ReadonlyArray<IssuedShare> = []
  const kernel = yield* makeKernelWithBus([threadsPlugin, makeParticipantsPlugin(), makeMembersPlugin({ owners: ['root'] }), issuing(() => rows)])
  for (const [who, name] of [
    [root, 'Root Owner'],
    [as(bobDid), 'Bob Peer'],
    [as(carolDid), 'Carol Elsewhere'],
    [as(daveDid), 'Dave Revoked'],
    [as(eveDid), 'Eve Expired'],
  ] as const)
    yield* kernel.invoke(participantsSet, { name }).pipe(withInvocation(who))
  const thread = yield* createThread(kernel, root, 'Review')
  const other = yield* createThread(kernel, root, 'Elsewhere')
  yield* kernel.invoke(threadsUnshare, { thread: thread.id }).pipe(withInvocation(root))
  yield* kernel.invoke(threadsShare, { thread: thread.id, with: 'guest:inv_vi:*', rights: ['read'] }).pipe(withInvocation(root))
  yield* send(kernel, thread.id, root, 'retries capped at three')

  const share = (grantee: string, threadId: string, over: Partial<IssuedShare> = {}): IssuedShare => ({
    capabilityId: `cap-${grantee.slice(-6)}`,
    resource: `notre://${self}/thread/${threadId}`,
    kind: 'thread',
    name: 'Review',
    grantee,
    operations: ['messages.list', 'messages.watch', 'messages.send'],
    grantedAt: 1,
    expiresAt: now + 3_600_000,
    revoked: false,
    ...over,
  })
  rows = [share(bobDid, thread.id), share(carolDid, other.id), share(daveDid, thread.id, { revoked: true }), share(eveDid, thread.id, { expiresAt: now - 1 })]

  return { kernel }
})

describe('a guest names the people of other installations its thread shows (multiplayer M54)', () => {
  it.effect('a peer sharing the thread reads by name; one whose share is revoked, expired or for another thread stays neutral', () =>
    Effect.gen(function* () {
      const { kernel } = yield* setup
      const answer = yield* kernel.invoke(participantsResolve, { ids: [bobDid, carolDid, daveDid, eveDid] }).pipe(withInvocation(vi))
      assert.deepStrictEqual(
        answer.profiles.map(profile => profile.name),
        ['Bob Peer', 'Someone', 'Someone', 'Someone'],
      )
    }).pipe(Effect.provide(database)),
  )
})
