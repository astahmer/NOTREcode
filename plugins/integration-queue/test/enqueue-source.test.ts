import * as NodeServices from '@effect/platform-node/NodeServices'
import { assert, describe, it } from '@effect/vitest'
import { contribute } from '@notrecode/kernel/contribution'
import { withInvocation } from '@notrecode/kernel/invocation'
import { makeKernel } from '@notrecode/kernel/kernel'
import { definePlugin } from '@notrecode/kernel/plugin'
import { human } from '@notrecode/kernel-test/invocation'
import { runsPlugin } from '@notrecode/runs'
import { SqlitePlatform } from '@notrecode/storage-sqlite'
import { workspacesGet } from '@notrecode/workspace/contracts'
import { Effect, Exit, FileSystem, Path, Schema } from 'effect'
import { integrationsList, landingEnqueue, LandingRequest } from '../src/contracts.ts'
import { integrationQueuePlugin } from '../src/index.ts'
import { scratchJjRepo } from './scratch-jj-repo.ts'

const alice = human('alice', { correlationId: 'test' })
const revisionId = '0123456789ab'
const bookmark = 'l-r121-new'

/** Every thread has a workspace on `/repo` at `main`: enough for an enqueue, nothing lands while the queue is paused. */
const workspaces = definePlugin({
  id: 'workspaces-fixture',
  version: '1.0.0',
  operations: [workspacesGet],
  setup: Effect.succeed([
    contribute(workspacesGet).impl({
      name: 'fixture',
      strength: 'default',
      run: input =>
        Effect.succeed({
          thread: input.thread,
          project: '/repo',
          name: `thread-${input.thread}`,
          path: `/repo/.ws/${input.thread}`,
          base: 'main',
          vcs: 'jj' as const,
          createdAt: 0,
          repos: [],
        }),
    }),
  ]),
})

const validInputs: ReadonlyArray<unknown> = [
  { thread: 't-1' },
  { source: 'thread', thread: 't-2' },
  { source: 'thread', thread: 't-3', description: 'Fix the redirect', expectedSourceCommit: 'a'.repeat(40) },
  { source: 'revision', id: revisionId, bookmark },
  { id: revisionId, bookmark },
]

const invalidInputs: ReadonlyArray<readonly [string, unknown]> = [
  ['no source fields', {}],
  ['a revision without bookmark', { id: revisionId }],
  ['a revision without id', { bookmark }],
  ['a revision with no source and a description', { description: 'Fix the redirect' }],
  ['a revision source without id', { source: 'revision', bookmark }],
  ['a revision source without bookmark', { source: 'revision', id: revisionId }],
  ['a revision source with a thread', { source: 'revision', id: revisionId, bookmark, thread: 't-1' }],
  ['a revision source with a description', { source: 'revision', id: revisionId, bookmark, description: 'Fix the redirect' }],
  ['a thread source without thread', { source: 'thread' }],
  ['a thread source with a revision id', { source: 'thread', thread: 't-1', id: revisionId }],
  ['a thread source with a revision bookmark', { source: 'thread', thread: 't-1', bookmark }],
  ['thread and revision fields without a source', { thread: 't-1', id: revisionId, bookmark }],
]

describe('landing.enqueue sources', () => {
  it.effect('accepts each valid source combination and both union branches', () =>
    Effect.gen(function* () {
      const decoded = yield* Effect.forEach(validInputs, input => Schema.decodeUnknownEffect(landingEnqueue.input)(input))
      assert.strictEqual(decoded.length, validInputs.length)
      const thread = yield* Schema.decodeUnknownEffect(LandingRequest)({
        source: 'thread',
        thread: 't-3',
        description: 'Fix the redirect',
        expectedSourceCommit: 'a'.repeat(40),
      })
      assert.deepStrictEqual(thread, {
        source: 'thread',
        thread: 't-3',
        description: 'Fix the redirect',
        expectedSourceCommit: 'a'.repeat(40),
      })
      const revision = yield* Schema.decodeUnknownEffect(LandingRequest)({ source: 'revision', id: revisionId, bookmark })
      assert.deepStrictEqual(revision, { source: 'revision', id: revisionId, bookmark })
    }),
  )

  it.effect('refuses every invalid source combination at the input Schema', () =>
    Effect.sync(() => {
      for (const [what, input] of invalidInputs) {
        const exit = Schema.decodeUnknownExit(landingEnqueue.input)(input)
        assert.isTrue(Exit.isFailure(exit), `${what} must not decode`)
      }
    }),
  )

  it.live(
    'a thread source queues through the integration store and its flat form is the same entry',
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem
        const path = yield* Path.Path
        const directory = yield* fs.makeTempDirectoryScoped({ prefix: 'notrecode-enqueue-source-' })
        yield* Effect.gen(function* () {
          const kernel = yield* makeKernel([runsPlugin(), workspaces, integrationQueuePlugin({ paused: true })])
          const bySource = yield* kernel.invoke(landingEnqueue, { source: 'thread', thread: 't-source' }).pipe(withInvocation(alice))
          assert.strictEqual(bySource.integration?.thread, 't-source')
          assert.strictEqual(bySource.integration?.status, 'queued')
          assert.deepStrictEqual(bySource.entries, [])
          assert.deepStrictEqual(bySource.workItems, [])
          assert.isNull(bySource.warning)
          const listed = yield* kernel.invoke(integrationsList, { thread: 't-source' })
          assert.deepStrictEqual(
            listed.map(entry => entry.id),
            [bySource.integration?.id],
          )
          const flat = yield* kernel.invoke(landingEnqueue, { thread: 't-source' }).pipe(withInvocation(alice))
          assert.strictEqual(flat.integration?.id, bySource.integration?.id, 'a thread already in flight is the same entry')
          const revision = yield* Effect.flip(kernel.invoke(landingEnqueue, { source: 'revision', id: revisionId, bookmark }).pipe(withInvocation(alice)))
          assert.strictEqual(revision._tag, 'LandingQueueUnavailable', 'a revision goes to the fleet ledger, not the thread store')
        }).pipe(Effect.provide(SqlitePlatform.node({ filename: path.join(directory, 'integrations.db') })))
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
    20_000,
  )

  it.live(
    'a revision source and the compatibility { id, bookmark } input queue the same ledger line',
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem
        const path = yield* Path.Path
        const directory = yield* fs.makeTempDirectoryScoped({ prefix: 'notrecode-enqueue-revision-' })
        const scratch = yield* scratchJjRepo
        const fixtures = path.resolve(yield* path.fromFileUrl(new URL('.', import.meta.url)), 'fixtures/fleet')
        const queue = path.join(directory, 'land-queue.txt')
        const ledger = path.join(directory, 'ledger.tsv')
        yield* fs.copy(path.join(fixtures, 'land-queue.txt'), queue)
        yield* fs.copy(path.join(fixtures, 'ledger.tsv'), ledger)
        const kernel = yield* makeKernel([runsPlugin(), integrationQueuePlugin({ paused: true, fleet: { queue, ledger, repo: scratch.repo } })]).pipe(
          Effect.provide(SqlitePlatform.node({ filename: path.join(directory, 'integrations.db') })),
        )
        const bySource = yield* kernel.invoke(landingEnqueue, { source: 'revision', id: scratch.clean, bookmark: 'l-r121-source' }).pipe(withInvocation(alice))
        assert.isNull(bySource.integration)
        assert.strictEqual(bySource.entries.at(-1)?.bookmark, 'l-r121-source')
        const legacy = yield* kernel.invoke(landingEnqueue, { id: scratch.clean, bookmark: 'l-r122-legacy' }).pipe(withInvocation(alice))
        assert.isNull(legacy.integration)
        assert.deepStrictEqual(
          legacy.entries.slice(-2).map(entry => entry.bookmark),
          ['l-r121-source', 'l-r122-legacy'],
        )
        const text = yield* fs.readFileString(ledger)
        assert.match(text, /\tl-r121-source\tqueued\tby=notrecode$/mu)
        assert.match(text, /\tl-r122-legacy\tqueued\tby=notrecode$/mu)
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
    25_000,
  )
})
