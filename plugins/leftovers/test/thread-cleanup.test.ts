import * as NodeServices from '@effect/platform-node/NodeServices'
import { assert, describe, it } from '@effect/vitest'
import { contribute } from '@notrecode/kernel/contribution'
import { withInvocation } from '@notrecode/kernel/invocation'
import { makeKernel } from '@notrecode/kernel/kernel'
import { definePlugin } from '@notrecode/kernel/plugin'
import { Effect, FileSystem, Path } from 'effect'
import { leftoversDeclare, leftoversList, leftoversOwn, leftoversOwnerGone, leftoversPreview } from '../src/contracts.ts'
import { leftoversPlugin } from '../src/index.ts'

/**
 * Thread cleanup, slice 1: a thread declares what it creates into the ownership ledger, and `leftovers.list { thread }`
 * plus `leftovers.preview { thread }` show everything that thread holds — at any age, never another thread's — with every
 * row of a thread that is not gone blocked. Real ledger file, real kernel; the thread owner is the one seam the threads
 * plugin fills in a full installation.
 */

const archived = 'thread-archived'
const open = 'thread-open'
const other = 'thread-other'

/** What the threads plugin answers for its threads: `archived` and `other` are gone, `open` is live. */
const threadsFixture = definePlugin({
  id: 'thread-cleanup-threads',
  version: '0.0.0',
  operations: [],
  setup: Effect.succeed([
    contribute(leftoversOwnerGone).impl({
      name: 'threads',
      match: { keys: ['thread'] },
      run: owner =>
        Effect.succeed(
          owner.thread === open
            ? { state: 'live' as const, reason: `thread ${open} is open`, since: null }
            : { state: 'gone' as const, reason: `thread ${owner.thread} is archived`, since: 0 },
        ),
    }),
  ]),
})

const fixture = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem
  const path = yield* Path.Path
  const dir = yield* fs.makeTempDirectoryScoped({ prefix: 'notrecode-thread-cleanup-' })
  const home = path.join(dir, 'home')
  // The default grace period on purpose: a thread archived today must still show everything it holds.
  const kernel = yield* makeKernel([leftoversPlugin({ home, kinds: ['owned'] }), threadsFixture])

  return { kernel, dir, fs, path }
})

const agentIn = (thread: string | undefined) =>
  withInvocation({
    participant: { id: 'agent:claude', kind: 'agent' },
    scope: thread === undefined ? {} : { thread },
    correlationId: 'thread-cleanup-test',
  })

describe('thread cleanup: declaration and preview', () => {
  it.effect('records a declaration under the calling thread, whatever the input claims', () =>
    Effect.gen(function* () {
      const { kernel } = yield* fixture
      const record = yield* kernel
        .invoke(leftoversDeclare, { kind: 'bookmark', key: 'feat/cleanup', title: 'bookmark feat/cleanup', detail: 'a jj bookmark', revision: 'abc123' })
        .pipe(agentIn(open))

      assert.strictEqual(record.id, 'owned:bookmark/feat/cleanup')
      assert.strictEqual(record.owner.thread, open)
      assert.deepStrictEqual(record.owner.by, { id: 'agent:claude', kind: 'agent' })
      assert.strictEqual(record.revision, 'abc123')
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  )

  it.effect('refuses a declaration outside a thread: nothing could ever release it', () =>
    Effect.gen(function* () {
      const { kernel } = yield* fixture
      const result = yield* kernel
        .invoke(leftoversDeclare, { kind: 'tmp', key: '/tmp/x', title: 'tmp dir', detail: 'scratch files' })
        .pipe(agentIn(undefined), Effect.flip)

      assert.include(result.message, 'thread')
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  )

  it.effect('lists one thread’s rows at any age, never another thread’s, and blocks a live thread', () =>
    Effect.gen(function* () {
      const { kernel, dir, fs, path } = yield* fixture
      const tmp = path.join(dir, '.tmp', 'archived-tmp')
      const marker = path.join(tmp, '.owner')
      yield* fs.makeDirectory(tmp, { recursive: true })
      const tmpRow = yield* kernel
        .invoke(leftoversDeclare, { kind: 'tmp', key: tmp, title: 'tmp dir', detail: 'scratch files', path: tmp, marker })
        .pipe(agentIn(archived))
      yield* fs.writeFileString(marker, `${tmpRow.id}\n`)
      yield* kernel
        .invoke(leftoversDeclare, { kind: 'remote-branch', key: 'origin/feat/x', title: 'origin/feat/x', detail: 'pushed branch', revision: 'def456' })
        .pipe(agentIn(archived))
      yield* kernel.invoke(leftoversDeclare, { kind: 'trigger', key: 'trg-1', title: 'nightly trigger', detail: 'a recurring wake' }).pipe(agentIn(open))
      yield* kernel.invoke(leftoversOwn, {
        kind: 'tmp',
        key: path.join(dir, 'other-tmp'),
        title: 'other thread tmp',
        detail: 'not ours',
        owner: { thread: other, by: null, test: false, pid: null, since: 0 },
      })

      const ofArchived = yield* kernel.invoke(leftoversList, { thread: archived, refresh: true })
      const ids = ofArchived.items.map(item => item.id).toSorted()
      assert.deepStrictEqual(ids, ['owned:remote-branch/origin/feat/x', tmpRow.id].toSorted(), 'fresh rows of the thread, none of another')
      const tmpItem = ofArchived.items.find(item => item.id === tmpRow.id)
      assert.isTrue(tmpItem?.removable, 'a marked folder of a gone thread is removable')
      const remote = ofArchived.items.find(item => item.id === 'owned:remote-branch/origin/feat/x')
      assert.isFalse(remote?.removable, 'a remote branch has no release provider yet')
      assert.include(remote?.blocker ?? '', 'remote-branch')

      const ofOpen = yield* kernel.invoke(leftoversList, { thread: open, refresh: true })
      assert.deepStrictEqual(
        ofOpen.items.map(item => item.id),
        ['owned:trigger/trg-1'],
      )
      assert.isFalse(ofOpen.items[0]?.removable, 'nothing of a live thread is released')
      assert.include(ofOpen.items[0]?.blocker ?? '', 'open')

      const unscoped = yield* kernel.invoke(leftoversList, { refresh: true })
      assert.deepStrictEqual(unscoped.items, [], 'without a thread the grace period still hides fresh rows')
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  )

  it.effect('previews a thread’s release: the marked folder will go, the rest is blocked with why', () =>
    Effect.gen(function* () {
      const { kernel, dir, fs, path } = yield* fixture
      const tmp = path.join(dir, '.tmp', 'archived-tmp')
      const marker = path.join(tmp, '.owner')
      yield* fs.makeDirectory(tmp, { recursive: true })
      const tmpRow = yield* kernel
        .invoke(leftoversDeclare, { kind: 'tmp', key: tmp, title: 'tmp dir', detail: 'scratch files', path: tmp, marker })
        .pipe(agentIn(archived))
      yield* fs.writeFileString(marker, `${tmpRow.id}\n`)
      const bookmark = yield* kernel
        .invoke(leftoversDeclare, { kind: 'bookmark', key: 'feat/x', title: 'bookmark feat/x', detail: 'a jj bookmark', revision: 'abc' })
        .pipe(agentIn(archived))

      const receipt = yield* kernel.invoke(leftoversPreview, { action: 'remove', ids: [tmpRow.id, bookmark.id], thread: archived })
      const outcomes = Object.fromEntries(receipt.items.map(item => [item.id, item.outcome]))
      assert.deepStrictEqual(outcomes, { [tmpRow.id]: 'will', [bookmark.id]: 'blocked' })
      assert.deepStrictEqual(receipt.counts, { will: 1, blocked: 1, skipped: 0 })
      assert.isTrue(yield* fs.exists(tmp), 'a preview changes nothing')
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  )
})
