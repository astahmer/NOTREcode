import * as NodeServices from '@effect/platform-node/NodeServices'
import { assert, describe, it } from '@effect/vitest'
import { withInvocation } from '@notrecode/kernel/invocation'
import { type KernelShape } from '@notrecode/kernel/kernel-service'
import { leftoversPlugin, type LeftoversOptions } from '@notrecode/leftovers'
import { leftoversList, leftoversOwn } from '@notrecode/leftovers/contracts'
import { threadsArchive, threadsCreate, threadsPurge } from '@notrecode/threads/contracts'
import { Effect, FileSystem, Logger, Path, Queue, Schema } from 'effect'
import { ChildProcess } from 'effect/process'
import { TestClock } from 'effect/testing'
import { artifactsGet, artifactsPut } from '../src/contracts.ts'
import { alice, artifactsKernel, pngBase64, pngBytes, scratch, type Scratch } from './harness.ts'

/**
 * Auto-reap over the real owners: the threads plugin dates each archive, the artifacts plugin lists and deletes its
 * blobs, and the leftovers ledger deletes a scratch home only while its marker names the record. The sweep period is the
 * whole grace period plus a day, so one clock jump runs exactly one sweep.
 */
const sweepMinutes = 8 * 24 * 60
const swept = 'leftovers: auto-reap swept'

/** What a sweep's line says it refused, each with its owner's reason. */
const SweepRefusals = Schema.Struct({ refused: Schema.Array(Schema.Struct({ id: Schema.String, message: Schema.String })) })

/** A kernel with threads, artifacts and leftovers; each auto-reap sweep's one log line lands in `sweeps`. */
const reapKernel = (dir: Scratch, leftovers: LeftoversOptions) =>
  Effect.gen(function* () {
    const sweeps = yield* Queue.unbounded<ReadonlyArray<unknown>>()
    const collector = Logger.make(options => {
      const message = Array.isArray(options.message) ? options.message : [options.message]
      if (message[0] === swept) Queue.offerUnsafe(sweeps, message)
    })
    const kernel = yield* artifactsKernel({
      scratch: dir,
      providers: [leftoversPlugin({ kinds: ['artifact', 'owned'], home: dir.join('home'), ...leftovers })],
    }).pipe(Effect.provide(Logger.layer([collector], { mergeWithExisting: true })))

    return { kernel, sweeps }
  })

/** A scratch home owned by `thread`, recorded in the ledger with the marker removal checks and its dev process group. */
const scratchHome = (kernel: KernelShape, dir: Scratch, name: string, thread: string, processGroup: number | null = null) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem
    const path = yield* Path.Path
    const root = dir.join('scratch', name)
    const marker = path.join(root, 'owner')
    yield* fs.makeDirectory(root, { recursive: true })
    const record = yield* kernel.invoke(leftoversOwn, {
      kind: 'scratch',
      key: root,
      title: `scratch instance ${name}`,
      detail: `a verification scratch instance at ${root}`,
      owner: { thread, by: { id: 'verification', kind: 'service' }, test: true, pid: null, since: 0 },
      path: root,
      marker,
      processGroup,
    })
    yield* fs.writeFileString(marker, `${record.id}\n`)

    return { id: record.id, root }
  })

/** A real process leading its own group, as a scratch dev server does; the scope stops it. */
const processGroupOf = (options: { readonly running: boolean }) =>
  Effect.gen(function* () {
    const handle = yield* ChildProcess.make(globalThis.process.execPath, ['-e', options.running ? 'setInterval(() => {}, 1000)' : ''], {
      detached: true,
      stdin: 'ignore',
      stdout: 'ignore',
      stderr: 'ignore',
    })
    if (!options.running) yield* handle.exitCode

    return Number(handle.pid)
  })

const exists = (kernel: KernelShape, id: string) =>
  kernel.invoke(artifactsGet, { id }).pipe(
    Effect.as(true),
    Effect.catchTag('ArtifactNotFound', () => Effect.succeed(false)),
  )

describe('leftovers auto-reap of scratch homes and artifacts', () => {
  it.effect(
    'removes what a thread archived past the grace period left, and keeps pinned, held, younger and open-thread ones',
    () =>
      Effect.gen(function* () {
        const dir = yield* scratch
        const fs = yield* FileSystem.FileSystem
        const { kernel, sweeps } = yield* reapKernel(dir, { autoReap: true, autoReapAfterDays: 7, autoScanIntervalMinutes: sweepMinutes })
        const old = yield* kernel.invoke(threadsCreate, { title: 'Archived long ago' })
        const young = yield* kernel.invoke(threadsCreate, { title: 'Archived recently' })
        const open = yield* kernel.invoke(threadsCreate, { title: 'Still open' })
        const oldArtifact = yield* kernel.invoke(artifactsPut, { text: 'old output', thread: old.id })
        const oldPinned = yield* kernel.invoke(artifactsPut, { text: 'old attachment', thread: old.id, pinned: true })
        const oldHeld = yield* kernel.invoke(artifactsPut, { text: "old run's prompt", thread: old.id, holder: 'run:r1' })
        const youngArtifact = yield* kernel.invoke(artifactsPut, { text: 'young output', thread: young.id })
        const openArtifact = yield* kernel.invoke(artifactsPut, { text: 'open output', thread: open.id })
        const oldScratch = yield* scratchHome(kernel, dir, 'old', old.id)
        const youngScratch = yield* scratchHome(kernel, dir, 'young', young.id)
        const openScratch = yield* scratchHome(kernel, dir, 'open', open.id)

        yield* kernel.invoke(threadsArchive, { thread: old.id })
        yield* TestClock.adjust('3 days')
        yield* kernel.invoke(threadsArchive, { thread: young.id })
        yield* TestClock.adjust('5 days')
        const event = yield* Queue.take(sweeps)

        assert.isFalse(yield* exists(kernel, oldArtifact.id), 'an unpinned artifact of a thread archived 8 days ago goes')
        assert.isFalse(yield* fs.exists(oldScratch.root), 'a scratch home of a thread archived 8 days ago goes')
        assert.isTrue(yield* exists(kernel, oldPinned.id), 'a pinned artifact stays')
        assert.isTrue(yield* exists(kernel, oldHeld.id), 'an artifact a holder keeps stays')
        assert.isTrue(yield* exists(kernel, youngArtifact.id), 'a thread archived 5 days ago is inside the grace period')
        assert.isTrue(yield* fs.exists(youngScratch.root), 'so is its scratch home')
        assert.isTrue(yield* exists(kernel, openArtifact.id), 'an open thread keeps its artifact')
        assert.isTrue(yield* fs.exists(openScratch.root), 'and its scratch home')
        assert.deepInclude(event[1], {
          removed: [`artifact:${oldArtifact.id}`, oldScratch.id].toSorted(),
          refused: [],
          graceDays: 7,
        })
      }).pipe(withInvocation(alice), Effect.scoped, Effect.provide(NodeServices.layer)),
    // It boots SQLite for threads and artifacts and migrates both.
    15_000,
  )

  it.effect(
    'keeps every picture of a thread archived long ago: a stored one, and the scratch home that holds one',
    () =>
      Effect.gen(function* () {
        const dir = yield* scratch
        const fs = yield* FileSystem.FileSystem
        const path = yield* Path.Path
        const { kernel, sweeps } = yield* reapKernel(dir, { autoReap: true, autoReapAfterDays: 7, autoScanIntervalMinutes: sweepMinutes })
        const old = yield* kernel.invoke(threadsCreate, { title: 'Archived long ago' })
        const picture = yield* kernel.invoke(artifactsPut, { base64: pngBase64, thread: old.id })
        const text = yield* kernel.invoke(artifactsPut, { text: 'old output', thread: old.id })
        const pictured = yield* scratchHome(kernel, dir, 'pictured', old.id)
        const plain = yield* scratchHome(kernel, dir, 'plain', old.id)
        const shot = path.join(pictured.root, 'shots', 'After.PNG')
        yield* fs.makeDirectory(path.dirname(shot), { recursive: true })
        yield* fs.writeFile(shot, pngBytes())
        yield* kernel.invoke(threadsArchive, { thread: old.id })
        yield* TestClock.adjust('8 days')
        const event = yield* Queue.take(sweeps)

        assert.isTrue(yield* exists(kernel, picture.id), 'nobody is known to have looked at it')
        assert.isTrue(yield* fs.exists(shot), 'nor at this one')
        // Positive control: the same sweep did run and took what holds no picture.
        assert.deepInclude(event[1], { removed: [`artifact:${text.id}`, plain.id].toSorted() })
        assert.isFalse(yield* fs.exists(plain.root))
      }).pipe(withInvocation(alice), Effect.scoped, Effect.provide(NodeServices.layer)),
    15_000,
  )

  it.effect(
    'dates a purged thread from its purge: removes what it left once the grace period passed, keeps it before',
    () =>
      Effect.gen(function* () {
        const dir = yield* scratch
        const fs = yield* FileSystem.FileSystem
        const { kernel, sweeps } = yield* reapKernel(dir, { autoReap: true, autoReapAfterDays: 7, autoScanIntervalMinutes: sweepMinutes })
        const early = yield* kernel.invoke(threadsCreate, { title: 'Purged long ago' })
        const late = yield* kernel.invoke(threadsCreate, { title: 'Purged recently' })
        const earlyArtifact = yield* kernel.invoke(artifactsPut, { text: 'early output', thread: early.id })
        const lateArtifact = yield* kernel.invoke(artifactsPut, { text: 'late output', thread: late.id })
        const earlyScratch = yield* scratchHome(kernel, dir, 'early', early.id)
        const lateScratch = yield* scratchHome(kernel, dir, 'late', late.id)
        yield* kernel.invoke(threadsArchive, { thread: early.id })
        yield* kernel.invoke(threadsArchive, { thread: late.id })

        yield* kernel.invoke(threadsPurge, { threads: [early.id], confirm: true })
        yield* TestClock.adjust('3 days')
        yield* kernel.invoke(threadsPurge, { threads: [late.id], confirm: true })
        yield* TestClock.adjust('5 days')
        const event = yield* Queue.take(sweeps)

        assert.isFalse(yield* exists(kernel, earlyArtifact.id), 'an artifact of a thread purged 8 days ago goes')
        assert.isFalse(yield* fs.exists(earlyScratch.root), 'so does its scratch home')
        assert.isTrue(yield* exists(kernel, lateArtifact.id), 'a thread purged 5 days ago is inside the grace period, though archived 8 days ago')
        assert.isTrue(yield* fs.exists(lateScratch.root), 'so is its scratch home')
        assert.deepInclude(event[1], { removed: [`artifact:${earlyArtifact.id}`, earlyScratch.id].toSorted(), refused: [] })
      }).pipe(withInvocation(alice), Effect.scoped, Effect.provide(NodeServices.layer)),
    15_000,
  )

  it.effect(
    'never deletes a scratch home while the dev process group it recorded still runs, and deletes it once that group is gone',
    () =>
      Effect.gen(function* () {
        const dir = yield* scratch
        const fs = yield* FileSystem.FileSystem
        const { kernel, sweeps } = yield* reapKernel(dir, { autoReap: true, autoReapAfterDays: 7, autoScanIntervalMinutes: sweepMinutes })
        const old = yield* kernel.invoke(threadsCreate, { title: 'Archived long ago' })
        const running = yield* scratchHome(kernel, dir, 'running', old.id, yield* processGroupOf({ running: true }))
        const stopped = yield* scratchHome(kernel, dir, 'stopped', old.id, yield* processGroupOf({ running: false }))
        yield* kernel.invoke(threadsArchive, { thread: old.id })
        yield* TestClock.adjust('8 days')
        const event = yield* Queue.take(sweeps)

        assert.isTrue(yield* fs.exists(running.root), 'a dev server still runs inside it')
        assert.isFalse(yield* fs.exists(stopped.root), 'its dev server is gone, so the folder goes')
        assert.deepInclude(event[1], { removed: [stopped.id] })
        const { refused } = Schema.decodeUnknownSync(SweepRefusals)(event[1])
        assert.deepStrictEqual(
          refused.map(entry => entry.id),
          [running.id],
        )
        assert.match(refused[0]?.message ?? '', /still runs inside/)
      }).pipe(withInvocation(alice), Effect.scoped, Effect.provide(NodeServices.layer)),
    15_000,
  )

  it.effect(
    'removes nothing with autoReap off, though the same rows are listed',
    () =>
      Effect.gen(function* () {
        const dir = yield* scratch
        const fs = yield* FileSystem.FileSystem
        const { kernel } = yield* reapKernel(dir, { autoReapAfterDays: 7, autoScanIntervalMinutes: sweepMinutes })
        const old = yield* kernel.invoke(threadsCreate, { title: 'Archived long ago' })
        const artifact = yield* kernel.invoke(artifactsPut, { text: 'old output', thread: old.id })
        const home = yield* scratchHome(kernel, dir, 'old', old.id)
        yield* kernel.invoke(threadsArchive, { thread: old.id })
        yield* TestClock.adjust('8 days')

        const listed = yield* kernel.invoke(leftoversList, { kinds: ['artifact', 'owned'] })
        assert.deepStrictEqual(
          listed.items.map(item => item.id).toSorted(),
          [`artifact:${artifact.id}`, home.id].toSorted(),
          'both are leftovers a person can remove',
        )
        assert.isTrue(yield* exists(kernel, artifact.id))
        assert.isTrue(yield* fs.exists(home.root))
      }).pipe(withInvocation(alice), Effect.scoped, Effect.provide(NodeServices.layer)),
    15_000,
  )
})
