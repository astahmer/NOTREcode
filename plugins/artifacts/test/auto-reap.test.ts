import * as NodeServices from '@effect/platform-node/NodeServices'
import { assert, describe, it } from '@effect/vitest'
import { withInvocation } from '@notrecode/kernel/invocation'
import { type KernelShape } from '@notrecode/kernel/kernel-service'
import { leftoversPlugin, type LeftoversOptions } from '@notrecode/leftovers'
import { leftoversList, leftoversOwn } from '@notrecode/leftovers/contracts'
import { runRecorder } from '@notrecode/runtime-contracts/run-recorder'
import { SqlitePlatform } from '@notrecode/storage/platform-sqlite'
import { threadsArchive, threadsCreate, threadsDelete } from '@notrecode/threads/contracts'
import { Duration, Effect, FileSystem, Layer, Logger, Option, Path, Queue, Schema } from 'effect'
import { ChildProcess } from 'effect/process'
import { SqlClient } from 'effect/sql'
import { TestClock } from 'effect/testing'
import { ArtifactStore, blobMigrations, filesystemArtifactStore, sqliteArtifactStore } from '../src/blob-store.ts'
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

/** What a sweep's line says it took. */
const SweepCounts = Schema.Struct({ due: Schema.Int, removed: Schema.Array(Schema.String), refused: Schema.Array(Schema.Unknown) })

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
      providers: [leftoversPlugin({ kinds: ['artifact', 'owned'], home: dir.join('home'), autoReapStartDelay: Duration.minutes(sweepMinutes), ...leftovers })],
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
      made: ['home', 'state.json'],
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
    'keeps every page of a thread archived long ago, pinned or not: a stored one, and the scratch home that holds one',
    () =>
      Effect.gen(function* () {
        const dir = yield* scratch
        const fs = yield* FileSystem.FileSystem
        const { kernel, sweeps } = yield* reapKernel(dir, { autoReap: true, autoReapAfterDays: 7, autoScanIntervalMinutes: sweepMinutes })
        const old = yield* kernel.invoke(threadsCreate, { title: 'Archived long ago' })
        const page = yield* kernel.invoke(artifactsPut, { text: '<p>before and after</p>', mediaType: 'text/html', thread: old.id })
        const pinned = yield* kernel.invoke(artifactsPut, { text: '<p>pinned</p>', mediaType: 'text/html', thread: old.id, pinned: true })
        const named = yield* kernel.invoke(artifactsPut, { text: '<p>by name</p>', name: 'report.html', mediaType: 'text/plain', thread: old.id })
        const diagram = yield* kernel.invoke(artifactsPut, { text: 'graph TD; a-->b', mediaType: 'text/vnd.mermaid', thread: old.id })
        const text = yield* kernel.invoke(artifactsPut, { text: 'old output', thread: old.id })
        const paged = yield* scratchHome(kernel, dir, 'paged', old.id)
        const drawn = yield* scratchHome(kernel, dir, 'drawn', old.id)
        const plain = yield* scratchHome(kernel, dir, 'plain', old.id)
        yield* fs.writeFileString(`${paged.root}/Report.HTML`, '<p>look at me</p>')
        yield* fs.writeFileString(`${drawn.root}/chart.svg`, '<svg xmlns="http://www.w3.org/2000/svg"/>')
        yield* kernel.invoke(threadsArchive, { thread: old.id })
        yield* TestClock.adjust('8 days')
        const event = yield* Queue.take(sweeps)

        // Positive control: the same sweep took the tool output and the scratch home that holds nothing to look at.
        assert.deepInclude(event[1], { removed: [`artifact:${text.id}`, plain.id].toSorted() })
        for (const { id } of [page, pinned, named, diagram]) assert.isTrue(yield* exists(kernel, id), 'nobody is known to have looked at it')
        for (const { root } of [paged, drawn]) assert.isTrue(yield* fs.exists(root), 'nor at what this folder holds')
      }).pipe(withInvocation(alice), Effect.scoped, Effect.provide(NodeServices.layer)),
    15_000,
  )

  // One row per kind, each with a file stored by a person or an agent and a scratch home that holds one.
  for (const { kind, name, mediaType, text } of [
    { kind: 'report', name: 'findings.md', mediaType: 'text/markdown', text: '# Findings' },
    { kind: 'PDF report', name: 'findings.pdf', mediaType: 'application/pdf', text: '%PDF-1.4' },
    { kind: 'patch', name: 'repair.patch', mediaType: 'text/x-diff', text: '--- a\n+++ b\n' },
    { kind: 'measurement in a table', name: 'timings.csv', mediaType: 'text/csv', text: 'run,ms\n1,20\n' },
    { kind: 'measurement in JSON', name: 'timings.json', mediaType: 'application/json', text: '{"ms":20}' },
    { kind: 'measurement in plain text', name: 'timings.txt', mediaType: 'text/plain', text: '20 ms' },
  ])
    it.effect(
      `keeps every ${kind} of a thread archived long ago: a stored one, and the scratch home that holds one`,
      () =>
        Effect.gen(function* () {
          const dir = yield* scratch
          const fs = yield* FileSystem.FileSystem
          const { kernel, sweeps } = yield* reapKernel(dir, { autoReap: true, autoReapAfterDays: 7, autoScanIntervalMinutes: sweepMinutes })
          const old = yield* kernel.invoke(threadsCreate, { title: 'Archived long ago' })
          const stored = yield* kernel.invoke(artifactsPut, { text, name, mediaType, thread: old.id })
          const output = yield* kernel.invoke(artifactsPut, { text: 'old output', thread: old.id })
          const prompt = yield* kernel
            .invoke(artifactsPut, { text: 'You are an agent', name: 'system-prompt.md', mediaType: 'text/markdown', thread: old.id })
            .pipe(withInvocation({ ...alice, participant: runRecorder }))
          const holding = yield* scratchHome(kernel, dir, 'holding', old.id)
          const plain = yield* scratchHome(kernel, dir, 'plain', old.id)
          yield* fs.writeFileString(`${holding.root}/${name}`, text)
          // What the scratch server wrote for itself is no measurement.
          yield* fs.makeDirectory(`${plain.root}/home/data`, { recursive: true })
          yield* fs.writeFileString(`${plain.root}/home/data/history.json`, '{}')
          yield* fs.writeFileString(`${plain.root}/state.json`, '{}')
          yield* kernel.invoke(threadsArchive, { thread: old.id })
          yield* TestClock.adjust('8 days')
          const event = yield* Queue.take(sweeps)

          // Positive control: the same sweep took the tool output, the recorded system prompt and the plain scratch home.
          assert.deepInclude(event[1], { removed: [`artifact:${output.id}`, `artifact:${prompt.id}`, plain.id].toSorted() })
          assert.isTrue(yield* exists(kernel, stored.id), 'nobody is known to have read it')
          assert.isTrue(yield* fs.exists(`${holding.root}/${name}`), 'nor what this folder holds')
        }).pipe(withInvocation(alice), Effect.scoped, Effect.provide(NodeServices.layer)),
      15_000,
    )

  it.effect(
    'keeps a scratch home whose own file store holds a file, whose name says nothing of what it is, and says so',
    () =>
      Effect.gen(function* () {
        const dir = yield* scratch
        const fs = yield* FileSystem.FileSystem
        const { kernel, sweeps } = yield* reapKernel(dir, { autoReap: true, autoReapAfterDays: 7, autoScanIntervalMinutes: sweepMinutes })
        const old = yield* kernel.invoke(threadsCreate, { title: 'Archived long ago' })
        const storing = yield* scratchHome(kernel, dir, 'storing', old.id)
        const empty = yield* scratchHome(kernel, dir, 'empty', old.id)
        yield* fs.makeDirectory(`${empty.root}/home/artifacts/sha256`, { recursive: true })
        // The scratch server's own store writes the picture, so this test follows the store wherever it puts its files.
        const stored = yield* Effect.gen(function* () {
          const store = yield* ArtifactStore
          const key = `sha256:${'ab12'.repeat(16)}`
          yield* store.write(key, Uint8Array.of(0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a))

          return Option.getOrThrow(yield* store.locate(key))
        }).pipe(Effect.provide(filesystemArtifactStore({ root: `${storing.root}/home/artifacts` })))
        yield* kernel.invoke(threadsArchive, { thread: old.id })
        yield* TestClock.adjust('8 days')
        yield* Queue.take(sweeps)

        assert.isFalse(yield* fs.exists(empty.root), 'the sweep ran: a home with an empty store goes')
        assert.isTrue(yield* fs.exists(stored), 'the picture in the store stays')
        const { items } = yield* kernel.invoke(leftoversList, { kinds: ['owned'], refresh: true })
        assert.match(items.find(item => item.id === storing.id)?.blocker ?? '', /1 stored file of unknown kind/u)
      }).pipe(withInvocation(alice), Effect.scoped, Effect.provide(NodeServices.layer)),
    15_000,
  )

  // On the real clock: deletions of one sweep wait for each other's write of the ledger, 10 ms at a time.
  it.live('one sweep deletes many scratch homes and forgets each record', () =>
    Effect.gen(function* () {
      const dir = yield* scratch
      const fs = yield* FileSystem.FileSystem
      const { kernel, sweeps } = yield* reapKernel(dir, { autoReap: true, autoReapAfterDays: 0, autoScanIntervalMinutes: 0.02 })
      const old = yield* kernel.invoke(threadsCreate, { title: 'Archived' })
      const homes = yield* Effect.forEach(
        Array.from({ length: 20 }, (_, index) => `home-${index}`),
        name => scratchHome(kernel, dir, name, old.id),
      )
      yield* kernel.invoke(threadsArchive, { thread: old.id })
      const receipt = yield* Queue.take(sweeps).pipe(
        Effect.flatMap(line => Schema.decodeUnknownEffect(SweepCounts)(line[1])),
        Effect.repeat({ until: line => line.due > 0 }),
      )

      assert.deepStrictEqual(receipt, { due: 20, removed: homes.map(home => home.id).toSorted(), refused: [] })
      for (const home of homes) assert.isFalse(yield* fs.exists(home.root), home.root)
      const { items } = yield* kernel.invoke(leftoversList, { kinds: ['owned'], refresh: true })
      assert.deepStrictEqual(items, [], 'the ledger forgot every one')
    }).pipe(withInvocation(alice), Effect.scoped, Effect.provide(NodeServices.layer)),
  )

  it.effect(
    'keeps a scratch home that stores files in its database, or whose database cannot be read, and says which',
    () =>
      Effect.gen(function* () {
        const dir = yield* scratch
        const fs = yield* FileSystem.FileSystem
        const { kernel, sweeps } = yield* reapKernel(dir, { autoReap: true, autoReapAfterDays: 7, autoScanIntervalMinutes: sweepMinutes })
        const old = yield* kernel.invoke(threadsCreate, { title: 'Archived long ago' })
        const homeOf = (name: string) =>
          Effect.tap(scratchHome(kernel, dir, name, old.id), home => fs.makeDirectory(`${home.root}/home/data`, { recursive: true }))
        const [storing, renamed, locked, damaged, empty] = yield* Effect.all([
          homeOf('storing'),
          homeOf('renamed'),
          homeOf('locked'),
          homeOf('damaged'),
          homeOf('empty'),
        ])
        const database = (filename: string) => SqlitePlatform.node({ filename })
        const migrate = Effect.forEach(blobMigrations, step => step.run)
        // The scratch server's own store writes the picture, so this test follows its table wherever that goes.
        const store = Effect.gen(function* () {
          yield* migrate
          const files = yield* ArtifactStore
          yield* files.write(`sha256:${'ab12'.repeat(16)}`, pngBytes())
        })
        const storeIn = (filename: string) => store.pipe(Effect.provide(Layer.provideMerge(sqliteArtifactStore, database(filename))))
        yield* storeIn(`${storing.root}/home/data/notrecode.sqlite`)
        yield* storeIn(`${renamed.root}/home/data/main`)
        yield* migrate.pipe(Effect.provide(database(`${empty.root}/home/data/notrecode.sqlite`)))
        yield* fs.writeFileString(`${damaged.root}/home/data/notrecode.sqlite`, 'not a database '.repeat(100))
        // Another program holds this one for itself until the test ends.
        const holder = yield* Layer.build(database(`${locked.root}/home/data/notrecode.sqlite`))
        yield* Effect.gen(function* () {
          const sql = yield* SqlClient.SqlClient
          yield* sql`PRAGMA locking_mode = EXCLUSIVE`
          yield* migrate
        }).pipe(Effect.provide(holder))
        yield* kernel.invoke(threadsArchive, { thread: old.id })
        yield* TestClock.adjust('8 days')
        yield* Queue.take(sweeps)

        assert.isFalse(yield* fs.exists(empty.root), 'the sweep ran: a home whose database stores no file goes')
        const { items } = yield* kernel.invoke(leftoversList, { kinds: ['owned'], refresh: true })
        const whyOf = (home: { readonly id: string }) => items.find(item => item.id === home.id)?.blocker ?? ''
        const homes = { storing, renamed, locked, damaged }
        const gone = yield* Effect.filter(Object.entries(homes), ([, home]) => Effect.map(fs.exists(home.root), there => !there))
        assert.deepStrictEqual(
          gone.map(([name]) => name),
          [],
          'these stay',
        )
        assert.match(whyOf(storing), /1 stored file of unknown kind in its database \(home\/data\/notrecode\.sqlite\)/u)
        assert.match(whyOf(renamed), /1 stored file of unknown kind in its database \(home\/data\/main\)/u)
        assert.match(whyOf(locked), /has a database that cannot be read \(home\/data\/notrecode\.sqlite\)/u)
        assert.match(whyOf(damaged), /has a database that cannot be read \(home\/data\/notrecode\.sqlite\)/u)
      }).pipe(withInvocation(alice), Effect.scoped, Effect.provide(NodeServices.layer)),
    15_000,
  )

  it.effect(
    'the list of what the automatic clean-up would remove is what the next sweep removes, and removes nothing itself',
    () =>
      Effect.gen(function* () {
        const dir = yield* scratch
        const fs = yield* FileSystem.FileSystem
        const { kernel, sweeps } = yield* reapKernel(dir, { autoReap: true, autoReapAfterDays: 7, autoScanIntervalMinutes: sweepMinutes })
        const old = yield* kernel.invoke(threadsCreate, { title: 'Archived long ago' })
        const young = yield* kernel.invoke(threadsCreate, { title: 'Archived recently' })
        const open = yield* kernel.invoke(threadsCreate, { title: 'Still open' })
        const output = yield* kernel.invoke(artifactsPut, { text: 'old output', thread: old.id })
        yield* kernel.invoke(artifactsPut, { text: '# found it', name: 'report.md', thread: old.id })
        yield* kernel.invoke(artifactsPut, { text: 'young output', thread: young.id })
        yield* kernel.invoke(artifactsPut, { text: 'open output', thread: open.id })
        const home = yield* scratchHome(kernel, dir, 'old', old.id)
        yield* scratchHome(kernel, dir, 'open', open.id)
        yield* kernel.invoke(threadsArchive, { thread: old.id })
        yield* TestClock.adjust('5 days')
        yield* kernel.invoke(threadsArchive, { thread: young.id })
        assert.deepStrictEqual((yield* kernel.invoke(leftoversList, { automatic: true })).items, [], 'nothing is due after 5 days')

        // The only sweep runs on day 8, so on day 7 and a half everything due is still there to be listed.
        yield* TestClock.adjust('60 hours')
        const listed = yield* kernel.invoke(leftoversList, { automatic: true })
        const ids = listed.items.map(item => item.id).toSorted()
        assert.deepStrictEqual(ids, [`artifact:${output.id}`, home.id].toSorted())
        assert.strictEqual(listed.automatic?.count, 2)
        assert.isTrue(yield* fs.exists(home.root), 'the list removes nothing')
        assert.isTrue(yield* exists(kernel, output.id))

        yield* TestClock.adjust('12 hours')
        assert.deepInclude((yield* Queue.take(sweeps))[1], { removed: ids, refused: [] })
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

        yield* kernel.invoke(threadsDelete, { threads: [early.id], confirm: true })
        yield* TestClock.adjust('3 days')
        yield* kernel.invoke(threadsDelete, { threads: [late.id], confirm: true })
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
