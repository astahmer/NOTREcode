import * as NodeServices from '@effect/platform-node/NodeServices'
import { assert, describe, it } from '@effect/vitest'
import { contribute } from '@notrecode/kernel/contribution'
import { CallerGrant, CurrentInvocation, withInvocation } from '@notrecode/kernel/invocation'
import { makeKernel } from '@notrecode/kernel/kernel'
import { type KernelShape } from '@notrecode/kernel/kernel-service'
import { defineOperation } from '@notrecode/kernel/operation'
import { definePlugin } from '@notrecode/kernel/plugin'
import { agent, human } from '@notrecode/kernel-test/invocation'
import { type Leftover, leftoversList, leftoversRemove } from '@notrecode/leftovers/contracts'
import { notifyPublish, notifyResolve } from '@notrecode/runtime-contracts/notifications'
import { SqlitePlatform } from '@notrecode/storage/platform-sqlite'
import { Deferred, Effect, FileSystem, Path, Schema } from 'effect'
import { SqlClient } from 'effect/sql'
import { ChildProcess, ChildProcessSpawner } from 'effect/process'
import { diskHeadroom, diskLiveness, diskPreview, diskReclaim, diskScan, diskSizes, diskUsage } from '../src/contracts.ts'
import { makeDiskPlugin } from '../src/plugin.ts'

const gib = 1024 ** 3

const workspacesList = defineOperation({
  id: 'workspaces.list',
  kind: 'query',
  description: 'test: the recorded thread workspaces',
  input: Schema.Struct({}),
  output: Schema.Array(Schema.Struct({ thread: Schema.String, path: Schema.String, project: Schema.String })),
})
const threadsList = defineOperation({
  id: 'threads.list',
  kind: 'query',
  description: 'test: thread titles',
  input: Schema.Struct({
    includeArchived: Schema.optionalKey(Schema.Boolean),
    limit: Schema.optionalKey(Schema.Number),
    cursor: Schema.optionalKey(Schema.String),
    localOnly: Schema.optionalKey(Schema.Boolean),
  }),
  output: Schema.Json,
})
const processesList = defineOperation({
  id: 'processes.list',
  kind: 'query',
  description: 'test: supervised processes',
  input: Schema.Struct({}),
  output: Schema.Json,
})
const hostMetrics = defineOperation({
  id: 'machine.metrics',
  kind: 'query',
  description: 'test: the volume',
  input: Schema.Struct({}),
  output: Schema.Json,
})
const workspacesRemove = defineOperation({
  id: 'workspaces.remove',
  kind: 'mutation',
  description: 'test: removes one workspace and records it',
  input: Schema.Struct({ thread: Schema.String, confirm: Schema.Literal(true) }),
  output: Schema.Json,
})

interface Fixtures {
  readonly workspaces: ReadonlyArray<{ thread: string; path: string; project: string }>
  readonly processes: ReadonlyArray<{ name: string; cwd: string; status: string; pid: number | null }>
  readonly removed: Array<string>
  /** Changed between reads by the warning test: this is the volume's free space. */
  readonly volume: { availableBytes: number }
  readonly notifications: Array<{ kind: string; title: string; producer?: string; granted?: boolean }>
  readonly resolved: Array<string>
  /** Set: `processes.list` signals `entered` and never answers, recording whether the walk waiting on it was interrupted. */
  readonly hold?: { readonly entered: Deferred.Deferred<void>; interrupted: boolean }
  /** Set: the thread copies `leftovers.list` answers; unset, no Leftovers plugin is loaded. */
  readonly leftovers?: ReadonlyArray<Leftover>
  /** Set: what `leftovers.remove` gives back to the volume, in bytes, as if deleting the copies freed it. */
  readonly removeFrees?: number
  /** Set: `processes.list` answers something no reader decodes, so nobody could say which processes run. */
  readonly processesUnreadable?: boolean
}

const copyAt = (path: string, held: Partial<Leftover> = {}): Leftover => ({
  id: `workspace:${path}`,
  kind: 'workspace',
  title: path,
  detail: 'test: an archived thread copy',
  since: null,
  removable: true,
  blocker: null,
  owner: null,
  ownerGone: true,
  path,
  ...held,
})

const standIns = (fixtures: Fixtures) =>
  definePlugin({
    id: 'disk-test-stand-ins',
    version: '1.0.0',
    operations: [
      workspacesList,
      threadsList,
      processesList,
      hostMetrics,
      workspacesRemove,
      notifyPublish,
      notifyResolve,
      ...(fixtures.leftovers === undefined ? [] : [leftoversList, leftoversRemove]),
    ],
    setup: Effect.succeed([
      ...(fixtures.leftovers === undefined
        ? []
        : [
            contribute(leftoversList).impl({
              name: 'copies',
              strength: 'default',
              run: () => Effect.succeed({ items: [...(fixtures.leftovers ?? [])], kinds: [], overBudget: [], asOf: 0, cached: false }),
            }),
            contribute(leftoversRemove).impl({
              name: 'copies',
              strength: 'default',
              run: input =>
                Effect.sync(() => {
                  fixtures.volume.availableBytes += fixtures.removeFrees ?? 0
                  return { outcomes: input.ids.map(id => ({ id, removed: true, message: 'removed' })) }
                }),
            }),
          ]),
      contribute(workspacesList).impl({ name: 'rows', strength: 'default', run: () => Effect.succeed([...fixtures.workspaces]) }),
      contribute(threadsList).impl({
        name: 'titles',
        strength: 'default',
        // One thread per page, a newer unrelated one first: a reader of the first page alone misses every workspace's title.
        run: input => {
          const threads = [
            { id: 'newer', title: 'A newer thread' },
            ...fixtures.workspaces.map(row => ({ id: row.thread, title: row.thread === 't1' ? 'Fix the disk' : 'Ship the panel' })),
          ]
          const at = Number(input.cursor ?? '0')
          return Effect.succeed({ threads: threads.slice(at, at + 1), next: at + 1 < threads.length ? String(at + 1) : null })
        },
      }),
      contribute(processesList).impl({
        name: 'rows',
        strength: 'default',
        run: () => {
          const hold = fixtures.hold
          if (fixtures.processesUnreadable === true) return Effect.succeed({ unreadable: true })
          if (hold === undefined) return Effect.succeed(fixtures.processes)
          return Deferred.succeed(hold.entered, undefined).pipe(
            Effect.andThen(Effect.never),
            Effect.onInterrupt(() =>
              Effect.sync(() => {
                hold.interrupted = true
              }),
            ),
          )
        },
      }),
      contribute(hostMetrics).impl({
        name: 'volume',
        strength: 'default',
        run: () => Effect.succeed({ disk: { path: '/volume', totalBytes: 460 * gib, availableBytes: fixtures.volume.availableBytes } }),
      }),
      contribute(notifyPublish).impl({
        name: 'recorder',
        strength: 'default',
        run: input =>
          Effect.gen(function* () {
            // The center accepts a kind only from its registered producer, invoked with no caller grant: record both.
            const invocation = yield* CurrentInvocation
            const granted = (yield* CallerGrant) !== undefined

            fixtures.notifications.push({
              kind: input.kind,
              title: input.title,
              producer: `${invocation.participant.kind}:${invocation.participant.id}`,
              granted,
            })
            return { _tag: 'Accepted' as const }
          }),
      }),
      contribute(notifyResolve).impl({
        name: 'recorder',
        strength: 'default',
        run: input =>
          Effect.sync(() => {
            fixtures.resolved.push(input.dedupeKey ?? input.kind)
            return { _tag: 'Accepted' as const }
          }),
      }),
      contribute(workspacesRemove).impl({
        name: 'rows',
        strength: 'default',
        run: input =>
          Effect.sync(() => {
            fixtures.removed.push(input.thread)
            return { removed: true }
          }),
      }),
    ]),
  })

const databaseFile = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem
  const path = yield* Path.Path

  return path.join(yield* fs.makeTempDirectoryScoped(), 'disk.db')
})

const makeTree = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem
  const path = yield* Path.Path
  const base = yield* fs.makeTempDirectoryScoped({ prefix: 'notrecode-disk-usage-' })
  const one = path.join(base, 'one')
  const two = path.join(base, 'two')
  yield* fs.makeDirectory(path.join(one, 'src'), { recursive: true })
  yield* fs.makeDirectory(path.join(one, 'node_modules', 'pkg'), { recursive: true })
  yield* fs.makeDirectory(path.join(two, 'dist'), { recursive: true })
  yield* fs.writeFileString(path.join(one, 'src', 'main.ts'), 'x'.repeat(64))
  yield* fs.writeFileString(path.join(one, 'node_modules', 'pkg', 'index.js'), 'y'.repeat(256))
  yield* fs.writeFileString(path.join(two, 'dist', 'app.js'), 'z'.repeat(128))

  return { fs, path, base, one, two }
})

/** The first read runs the walk inline in these tests (`inlineScan`), so it answers with the snapshot already. */
const firstUsage = (kernel: KernelShape) => kernel.invoke(diskUsage, {})

describe('the disk plugin', () => {
  it.live('attributes a workspace to its thread, breaks it down by role and keeps the volume', () =>
    Effect.gen(function* () {
      const filename = yield* databaseFile
      const tree = yield* makeTree
      yield* Effect.gen(function* () {
        const fixtures: Fixtures = {
          workspaces: [{ thread: 't1', path: tree.one, project: '/project' }],
          processes: [],
          removed: [],
          volume: { availableBytes: 40 * gib },
          notifications: [],
          resolved: [],
        }
        const kernel = yield* makeKernel([
          standIns(fixtures),
          makeDiskPlugin({ liveWriteMs: 0, staleAfterMs: 60 * 60_000, scan: true, includeCaches: false, inlineScan: true }),
        ])
        const usage = yield* firstUsage(kernel)
        assert.notStrictEqual(usage.scan.at, null, 'the inline walk has a snapshot by the first read')
        assert.strictEqual(usage.threads.length, 1)
        const row = usage.threads[0]
        assert.isDefined(row)
        assert.strictEqual(row.thread, 't1')
        assert.strictEqual(row.title, 'Fix the disk')
        assert.isAtLeast(row.sizeBytes, 4096)
        assert.isAtLeast(row.roles.dependencies, 4096, 'node_modules is a dependency tree')
        assert.isAtLeast(row.roles.checkout, 4096)
        assert.strictEqual(row.state, 'quiet')
        assert.match(row.checked, /^no file written for \d+ (minute|hour|day)s?$/u)
        assert.isNull(row.blocked)
        assert.strictEqual(usage.volume.floorBytes, Math.max(15 * gib, Math.round((460 * gib * 5) / 100)))
        assert.strictEqual(usage.scan.state, 'done')
        // A volume that clones leaves node_modules to the clone probe, so the walk itself may stat only the checkout file.
        assert.isAtLeast(usage.scan.files, 1)
        assert.isTrue(row.complete)
      }).pipe(Effect.provide(SqlitePlatform.node({ filename })))
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  )

  // Owner 2026-12-17: Storage listed a deleted thread folder as a read error and a 0 B "unknown" row on every walk.
  it.live('reports a thread whose folder is gone as a stale record, not as an error or an empty row', () =>
    Effect.gen(function* () {
      const filename = yield* databaseFile
      const tree = yield* makeTree
      yield* Effect.gen(function* () {
        const fixtures: Fixtures = {
          workspaces: [
            { thread: 't1', path: tree.one, project: '/project' },
            { thread: 'lost', path: tree.path.join(tree.base, 'deleted'), project: '/project' },
          ],
          processes: [],
          removed: [],
          volume: { availableBytes: 40 * gib },
          notifications: [],
          resolved: [],
        }
        const kernel = yield* makeKernel([
          standIns(fixtures),
          makeDiskPlugin({ liveWriteMs: 0, staleAfterMs: 60 * 60_000, scan: true, includeCaches: false, inlineScan: true }),
        ])
        const usage = yield* firstUsage(kernel)
        assert.deepStrictEqual(
          usage.threads.map(row => row.thread),
          ['t1'],
        )
        assert.deepStrictEqual(
          usage.gone.map(row => [row.thread, row.path]),
          [['lost', tree.path.join(tree.base, 'deleted')]],
        )
        assert.deepStrictEqual(usage.scan.errors, [])
      }).pipe(Effect.provide(SqlitePlatform.node({ filename })))
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  )

  // Owner 2026-12-11: during a restart the old server logged "the disk snapshot could not be saved … database is not
  // open": a background walk outlived the server and wrote into its closed database.
  it.live('a background walk stops with the server, so it never writes into a closed database', () =>
    Effect.gen(function* () {
      const filename = yield* databaseFile
      const tree = yield* makeTree
      const hold = { entered: yield* Deferred.make<void>(), interrupted: false }
      const fixtures: Fixtures = {
        workspaces: [{ thread: 't1', path: tree.one, project: '/project' }],
        processes: [],
        removed: [],
        volume: { availableBytes: 40 * gib },
        notifications: [],
        resolved: [],
        hold,
      }
      yield* Effect.gen(function* () {
        const kernel = yield* makeKernel([
          standIns(fixtures),
          makeDiskPlugin({ liveWriteMs: 0, staleAfterMs: 60 * 60_000, scan: true, includeCaches: false, watch: false }),
        ])
        yield* kernel.invoke(diskScan, {}).pipe(withInvocation(human('alice', { correlationId: 'test-disk-scan' })))
        yield* Deferred.await(hold.entered)
      }).pipe(Effect.scoped, Effect.provide(SqlitePlatform.node({ filename })))
      assert.isTrue(hold.interrupted, 'the walk in flight ended with the server instead of reaching its save')
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  )

  it.live("answers a leftover's bytes by path, null when the walk did not measure it, and judges liveness fail-closed", () =>
    Effect.gen(function* () {
      const filename = yield* databaseFile
      const tree = yield* makeTree
      yield* Effect.gen(function* () {
        const fixtures: Fixtures = {
          workspaces: [
            { thread: 't1', path: tree.one, project: '/project' },
            { thread: 't2', path: tree.two, project: '/project' },
          ],
          processes: [{ name: 'vite', cwd: tree.two, status: 'running', pid: 4242 }],
          removed: [],
          volume: { availableBytes: 40 * gib },
          notifications: [],
          resolved: [],
        }
        const kernel = yield* makeKernel([
          standIns(fixtures),
          makeDiskPlugin({ liveWriteMs: 0, staleAfterMs: 60 * 60_000, scan: true, includeCaches: false, inlineScan: true }),
        ])
        yield* firstUsage(kernel)
        const sizes = yield* kernel.invoke(diskSizes, { paths: [tree.one, '/not/measured'] })
        const measured = sizes.sizes.find(row => row.path === tree.one)
        assert.isDefined(measured)
        assert.isAtLeast(measured.sizeBytes ?? 0, 4096, 'the measured workspace has bytes')
        assert.isNotNull(measured.measuredAt)
        assert.strictEqual(sizes.sizes.find(row => row.path === '/not/measured')?.sizeBytes, null, 'unknown is null, never 0')
        const busy = yield* kernel.invoke(diskLiveness, { path: tree.two })
        assert.strictEqual(busy.state, 'in-use')
        assert.strictEqual(busy.by, 'vite')
        assert.strictEqual(busy.pid, 4242)
        const idle = yield* kernel.invoke(diskLiveness, { path: tree.one })
        assert.strictEqual(idle.state, 'idle')
        const preview = yield* kernel.invoke(diskPreview, { kind: 'store-prune', ids: ['cache:none'] })
        assert.strictEqual(preview.items.length, 0)
        assert.strictEqual(preview.skipped[0]?.reason, 'not-found')
      }).pipe(Effect.provide(SqlitePlatform.node({ filename })))
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  )

  it.live('refuses the store prune to an agent before anything is removed, and a mismatched receipt changes nothing', () =>
    Effect.gen(function* () {
      const filename = yield* databaseFile
      const tree = yield* makeTree
      yield* Effect.gen(function* () {
        const fixtures: Fixtures = {
          workspaces: [{ thread: 't1', path: tree.one, project: '/project' }],
          processes: [],
          removed: [],
          volume: { availableBytes: 40 * gib },
          notifications: [],
          resolved: [],
        }
        const kernel = yield* makeKernel([
          standIns(fixtures),
          makeDiskPlugin({ liveWriteMs: 0, staleAfterMs: 60 * 60_000, scan: true, includeCaches: false, inlineScan: true }),
        ])
        yield* firstUsage(kernel)
        const asAgent = yield* Effect.flip(
          kernel
            .invoke(diskReclaim, { kind: 'store-prune', ids: ['cache:none'], expectedFreeBytes: 0, confirm: true })
            .pipe(withInvocation(agent('coder', { correlationId: 'test-disk-agent' }))),
        )
        if (asAgent._tag !== 'DiskReclaimRefused') assert.fail(`expected a refusal, got ${asAgent._tag}`)
        assert.strictEqual(asAgent.reason, 'not-a-person')
        const relayed = yield* Effect.flip(
          kernel
            .invoke(diskReclaim, { kind: 'store-prune', ids: ['cache:none'], expectedFreeBytes: 0, confirm: true })
            .pipe(withInvocation(human('bob', { onBehalfOf: { id: 'alice', kind: 'human' } }))),
        )
        if (relayed._tag !== 'DiskReclaimRefused') assert.fail(`expected a refusal, got ${relayed._tag}`)
        assert.strictEqual(relayed.reason, 'not-a-person')
        const wrongBytes = yield* Effect.flip(
          kernel
            .invoke(diskReclaim, { kind: 'store-prune', ids: ['cache:none'], expectedFreeBytes: 1, confirm: true })
            .pipe(withInvocation(human('alice', { correlationId: 'test-disk-reclaim' }))),
        )
        if (wrongBytes._tag !== 'DiskReclaimRefused') assert.fail(`expected a refusal, got ${wrongBytes._tag}`)
        assert.strictEqual(wrongBytes.reason, 'expected-bytes')
        assert.lengthOf(fixtures.removed, 0, 'nothing was removed')
      }).pipe(Effect.provide(SqlitePlatform.node({ filename })))
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  )

  it.live('warns once per crossing, resolves when space recovers and re-arms for the next one', () =>
    Effect.gen(function* () {
      const filename = yield* databaseFile
      const tree = yield* makeTree
      const fixtures: Fixtures = {
        workspaces: [{ thread: 't1', path: tree.one, project: '/project' }],
        processes: [],
        removed: [],
        volume: { availableBytes: 10 * gib },
        notifications: [],
        resolved: [],
      }
      yield* Effect.gen(function* () {
        const kernel = yield* makeKernel([
          standIns(fixtures),
          makeDiskPlugin({ liveWriteMs: 0, staleAfterMs: 60 * 60_000, scan: true, includeCaches: false, inlineScan: true, watchIntervalMs: 3_600_000 }),
        ])
        yield* firstUsage(kernel)
        assert.lengthOf(fixtures.notifications, 1, 'the first read under the floor publishes one notice')
        assert.strictEqual(fixtures.notifications[0]?.kind, 'disk.lowSpace')
        assert.strictEqual(fixtures.notifications[0]?.producer, 'service:disk', 'published as the producer the kind is registered under')
        assert.strictEqual(fixtures.notifications[0]?.granted, false, 'with no caller grant, as the center requires of a producer')
        yield* firstUsage(kernel)
        assert.lengthOf(fixtures.notifications, 1, 'a second read on the same crossing publishes nothing')
        fixtures.volume.availableBytes = 40 * gib
        yield* firstUsage(kernel)
        assert.lengthOf(fixtures.resolved, 1, 'recovering resolves the notice')
        fixtures.volume.availableBytes = 10 * gib
        yield* firstUsage(kernel)
        assert.lengthOf(fixtures.notifications, 2, 'the next crossing arms again')
      }).pipe(Effect.provide(SqlitePlatform.node({ filename })))
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  )

  it.live('answers the pre-flight headroom and scans on demand', () =>
    Effect.gen(function* () {
      const filename = yield* databaseFile
      const tree = yield* makeTree
      yield* Effect.gen(function* () {
        const fixtures: Fixtures = {
          workspaces: [{ thread: 't1', path: tree.one, project: '/project' }],
          processes: [],
          removed: [],
          volume: { availableBytes: 40 * gib },
          notifications: [],
          resolved: [],
          leftovers: [copyAt(tree.one)],
        }
        const kernel = yield* makeKernel([
          standIns(fixtures),
          makeDiskPlugin({ liveWriteMs: 0, staleAfterMs: 60 * 60_000, scan: true, includeCaches: false, inlineScan: true }),
        ])
        yield* firstUsage(kernel)
        const headroom = yield* kernel.invoke(diskHeadroom, { needBytes: 100 * gib })
        assert.isFalse(headroom.fits)
        assert.isAbove(headroom.reclaimableBytes, 0)
        assert.match(headroom.suggestion ?? '', /Reclaim/u)
        const fits = yield* kernel.invoke(diskHeadroom, { needBytes: 1024 })
        assert.isTrue(fits.fits)
        const scan = yield* kernel.invoke(diskScan, {})
        assert.include(['queued', 'running', 'done', 'partial'], scan.state)
      }).pipe(Effect.provide(SqlitePlatform.node({ filename })))
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  )

  it.live('headroom counts only the thread copies Leftovers calls safe, and none without Leftovers', () =>
    Effect.gen(function* () {
      const tree = yield* makeTree
      const headroomWith = (leftovers: ReadonlyArray<Leftover> | undefined) =>
        Effect.gen(function* () {
          const filename = yield* databaseFile
          return yield* Effect.gen(function* () {
            const fixtures: Fixtures = {
              workspaces: [
                { thread: 't1', path: tree.one, project: '/project' },
                { thread: 't2', path: tree.two, project: '/project' },
              ],
              processes: [],
              removed: [],
              volume: { availableBytes: 40 * gib },
              notifications: [],
              resolved: [],
              ...(leftovers === undefined ? {} : { leftovers }),
            }
            const kernel = yield* makeKernel([
              standIns(fixtures),
              makeDiskPlugin({ liveWriteMs: 0, staleAfterMs: 0, scan: true, includeCaches: false, inlineScan: true }),
            ])
            const usage = yield* firstUsage(kernel)
            const headroom = yield* kernel.invoke(diskHeadroom, { needBytes: 100 * gib })

            return { headroom, one: usage.threads.find(thread => thread.path === tree.one)?.uniqueBytes }
          }).pipe(Effect.provide(SqlitePlatform.node({ filename })))
        })

      const held = yield* headroomWith([copyAt(tree.one), copyAt(tree.two, { commits: 1 })])
      assert.strictEqual(held.headroom.reclaimableBytes, held.one, 'the copy holding a commit is not reclaimable, however quiet')
      assert.match(held.headroom.suggestion ?? '', /Fix the disk/u)
      const none = yield* headroomWith(undefined)
      assert.strictEqual(none.headroom.reclaimableBytes, 0, 'without Leftovers nothing is known safe')
      assert.isNull(none.headroom.suggestion)
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  )
  /** An APFS clone of a file another workspace holds: the bytes it costs are shared, the walk alone counted them twice. */
  it.live.skipIf(globalThis.process?.platform !== 'darwin')('counts a cloned file as shared, not as bytes a removal frees', () =>
    Effect.gen(function* () {
      const filename = yield* databaseFile
      const tree = yield* makeTree
      const original = tree.path.join(tree.one, 'node_modules', 'pkg', 'big.bin')
      yield* tree.fs.writeFile(
        original,
        new Uint8Array(65_536).map((_, index) => index % 251),
      )
      yield* tree.fs.makeDirectory(tree.path.join(tree.two, 'node_modules', 'pkg'), { recursive: true })
      const spawner = yield* ChildProcessSpawner.ChildProcessSpawner
      const cloned = yield* spawner.exitCode(ChildProcess.make('cp', ['-c', original, tree.path.join(tree.two, 'node_modules', 'pkg', 'big.bin')]))
      assert.strictEqual(Number(cloned), 0, 'cp -c clones on APFS')
      yield* Effect.gen(function* () {
        const fixtures: Fixtures = {
          workspaces: [
            { thread: 't1', path: tree.one, project: '/project' },
            { thread: 't2', path: tree.two, project: '/project' },
          ],
          processes: [],
          removed: [],
          volume: { availableBytes: 40 * gib },
          notifications: [],
          resolved: [],
        }
        const kernel = yield* makeKernel([
          standIns(fixtures),
          makeDiskPlugin({ liveWriteMs: 0, staleAfterMs: 60 * 60_000, scan: true, includeCaches: false, inlineScan: true }),
        ])
        yield* firstUsage(kernel)
        const { sizes } = yield* kernel.invoke(diskSizes, { paths: [tree.two] })
        const two = sizes[0]
        assert.isDefined(two)
        assert.isAtLeast(two.sizeBytes ?? 0, 65_536, 'the clone takes its full size in the walk')
        assert.isBelow(two.uniqueBytes ?? Number.POSITIVE_INFINITY, 65_536, 'the cloned bytes are not freed by removing this copy')
        assert.isAtLeast(two.uniqueBytes ?? 0, 128, 'its own file is still its own')
        assert.isFalse(two.estimated, 'the private bytes were measured')
      }).pipe(Effect.provide(SqlitePlatform.node({ filename })))
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  )

  it.live('measures what a Leftovers removal freed and records it with what the walk promised', () =>
    Effect.gen(function* () {
      const filename = yield* databaseFile
      const tree = yield* makeTree
      yield* Effect.gen(function* () {
        const fixtures: Fixtures = {
          workspaces: [{ thread: 't1', path: tree.one, project: '/project' }],
          processes: [],
          removed: [],
          volume: { availableBytes: 40 * gib },
          notifications: [],
          resolved: [],
          leftovers: [copyAt(tree.one)],
          removeFrees: 3 * gib,
        }
        const kernel = yield* makeKernel([
          standIns(fixtures),
          makeDiskPlugin({ liveWriteMs: 0, staleAfterMs: 60 * 60_000, scan: true, includeCaches: false, inlineScan: true }),
        ])
        const before = yield* firstUsage(kernel)
        const promised = before.threads.find(thread => thread.path === tree.one)?.uniqueBytes
        const result = yield* kernel
          .invoke(leftoversRemove, { ids: ['workspace:t1'], confirm: true })
          .pipe(withInvocation(human('alice', { correlationId: 'test-disk-freed' })))
        assert.strictEqual(result.freedBytes, 3 * gib, 'freed is the measured free-space change')
        const after = yield* kernel.invoke(diskUsage, {})
        assert.deepStrictEqual(
          after.ledger.map(row => ({ kind: row.kind, items: row.items, promisedBytes: row.promisedBytes, freedBytes: row.freedBytes })),
          [{ kind: 'workspace-remove', items: 1, promisedBytes: promised ?? -1, freedBytes: 3 * gib }],
        )
      }).pipe(Effect.provide(SqlitePlatform.node({ filename })))
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  )

  it.live('liveness is unknown while nobody can list the processes, even for a folder the walk measured', () =>
    Effect.gen(function* () {
      const filename = yield* databaseFile
      const tree = yield* makeTree
      yield* Effect.gen(function* () {
        const fixtures: Fixtures = {
          workspaces: [{ thread: 't1', path: tree.one, project: '/project' }],
          processes: [],
          processesUnreadable: true,
          removed: [],
          volume: { availableBytes: 40 * gib },
          notifications: [],
          resolved: [],
        }
        const kernel = yield* makeKernel([
          standIns(fixtures),
          makeDiskPlugin({ liveWriteMs: 0, staleAfterMs: 60 * 60_000, scan: true, includeCaches: false, inlineScan: true }),
        ])
        yield* firstUsage(kernel)
        assert.strictEqual((yield* kernel.invoke(diskLiveness, { path: tree.one })).state, 'unknown')
      }).pipe(Effect.provide(SqlitePlatform.node({ filename })))
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  )

  it.live('liveness is unknown for a path the walk did not measure', () =>
    Effect.gen(function* () {
      const filename = yield* databaseFile
      const tree = yield* makeTree
      yield* Effect.gen(function* () {
        const fixtures: Fixtures = {
          workspaces: [{ thread: 't1', path: tree.one, project: '/project' }],
          processes: [],
          removed: [],
          volume: { availableBytes: 40 * gib },
          notifications: [],
          resolved: [],
        }
        const kernel = yield* makeKernel([
          standIns(fixtures),
          makeDiskPlugin({ liveWriteMs: 0, staleAfterMs: 60 * 60_000, scan: true, includeCaches: false, inlineScan: true }),
        ])
        yield* firstUsage(kernel)
        assert.strictEqual((yield* kernel.invoke(diskLiveness, { path: '/not/measured' })).state, 'unknown')
      }).pipe(Effect.provide(SqlitePlatform.node({ filename })))
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  )

  it.live('liveness is idle for a measured folder nobody wrote in, and unknown once the walk is older than the live window', () =>
    Effect.gen(function* () {
      const filename = yield* databaseFile
      const tree = yield* makeTree
      const empty = tree.path.join(tree.base, 'empty')
      yield* tree.fs.makeDirectory(empty)
      yield* Effect.gen(function* () {
        const fixtures: Fixtures = {
          workspaces: [{ thread: 't3', path: empty, project: '/project' }],
          processes: [],
          removed: [],
          volume: { availableBytes: 40 * gib },
          notifications: [],
          resolved: [],
        }
        const kernel = yield* makeKernel([
          standIns(fixtures),
          makeDiskPlugin({ liveWriteMs: 60_000, staleAfterMs: 60 * 60_000, scan: true, includeCaches: false, inlineScan: true }),
        ])
        yield* firstUsage(kernel)
        assert.strictEqual((yield* kernel.invoke(diskLiveness, { path: empty })).state, 'idle')
        // The walk is now an hour old: writes since it are unseen, so "nobody wrote lately" is not known any more.
        const sql = yield* SqlClient.SqlClient
        yield* sql`UPDATE disk_snapshot SET at = 0`
        assert.strictEqual((yield* kernel.invoke(diskLiveness, { path: empty })).state, 'unknown')
      }).pipe(Effect.provide(SqlitePlatform.node({ filename })))
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  )
})
