import { makeKernelWithBus } from '@notrecode/events-bus/testing'
import { assert, describe, it } from '@effect/vitest'
import { CurrentInvocation, withInvocation } from '@notrecode/kernel/invocation'
import type { KernelShape } from '@notrecode/kernel/kernel-service'
import { Effect, Queue, Stream } from 'effect'
import { threadsArchive, threadsDelete, threadsGet } from '../src/contracts.ts'
import { foldersChanges, foldersCreate, foldersDelete, foldersList, foldersMove, foldersPlace, foldersRename } from '../src/folders-contracts.ts'
import { threadsPlugin } from '../src/index.ts'
import { agent, alice, bob, createThread, database } from './harness.ts'

const asAlice = withInvocation(alice)
const asBob = withInvocation(bob)

const listed = (kernel: KernelShape) => kernel.invoke(foldersList, {}).pipe(asAlice)
const paths = (kernel: KernelShape) => listed(kernel).pipe(Effect.map(({ folders }) => folders.map(folder => folder.path)))
const make = (kernel: KernelShape, name: string, parent?: string) =>
  kernel.invoke(foldersCreate, parent === undefined ? { name } : { name, parent }).pipe(asAlice)

/** A person's own folders for their threads (`threads.folders.*`): a place in the list, never a directory. */
describe('thread folders', () => {
  it.effect('folders nest to any depth and are listed in tree order, each with its path and open threads', () =>
    Effect.gen(function* () {
      const kernel = yield* makeKernelWithBus([threadsPlugin])
      const work = yield* make(kernel, 'Work')
      const acme = yield* make(kernel, 'Acme', work.id)
      yield* make(kernel, 'Release 10', acme.id)
      yield* make(kernel, 'Release 9', acme.id)
      yield* make(kernel, 'Home')
      const open = yield* createThread(kernel, { title: 'Fix login' })
      const archived = yield* createThread(kernel, { title: 'Old login' })
      yield* kernel.invoke(foldersPlace, { thread: open.id, folder: acme.id }).pipe(asAlice)
      yield* kernel.invoke(foldersPlace, { thread: archived.id, folder: acme.id }).pipe(asAlice)
      yield* kernel.invoke(threadsArchive, { thread: archived.id }).pipe(asAlice)

      assert.deepStrictEqual(yield* paths(kernel), ['Home', 'Work', 'Work / Acme', 'Work / Acme / Release 9', 'Work / Acme / Release 10'])
      const { folders, placements } = yield* listed(kernel)
      assert.strictEqual(folders.find(folder => folder.id === acme.id)?.threads, 1, 'an archived thread is not counted')
      assert.sameDeepMembers(
        [...placements],
        [
          { thread: open.id, folder: acme.id, archived: false },
          { thread: archived.id, folder: acme.id, archived: true },
        ],
      )
    }).pipe(Effect.provide(database)),
  )

  it.effect('a thread is in one folder at most, and moving it changes nothing of the thread', () =>
    Effect.gen(function* () {
      const kernel = yield* makeKernelWithBus([threadsPlugin])
      const thread = yield* createThread(kernel, { title: 'Fix login', project: '/work/app' })
      const before = yield* kernel.invoke(threadsGet, { thread: thread.id })
      const work = yield* make(kernel, 'Work')
      const home = yield* make(kernel, 'Home')
      const place = (folder?: string) => kernel.invoke(foldersPlace, { thread: thread.id, ...(folder === undefined ? {} : { folder }) }).pipe(asAlice)
      yield* place(work.id)
      assert.deepStrictEqual(yield* place(home.id), { thread: thread.id, folder: home.id })
      assert.deepStrictEqual((yield* listed(kernel)).placements, [{ thread: thread.id, folder: home.id, archived: false }])
      yield* place()
      assert.deepStrictEqual((yield* listed(kernel)).placements, [])
      assert.deepStrictEqual(yield* kernel.invoke(threadsGet, { thread: thread.id }), before)
    }).pipe(Effect.provide(database)),
  )

  it.effect('a folder moves with everything inside it, and never into itself', () =>
    Effect.gen(function* () {
      const kernel = yield* makeKernelWithBus([threadsPlugin])
      const work = yield* make(kernel, 'Work')
      const acme = yield* make(kernel, 'Acme', work.id)
      const release = yield* make(kernel, 'Release', acme.id)
      const home = yield* make(kernel, 'Home')
      const move = (folder: string, parent?: string) => kernel.invoke(foldersMove, { folder, ...(parent === undefined ? {} : { parent }) }).pipe(asAlice)

      assert.strictEqual((yield* Effect.flip(move(work.id, work.id)))._tag, 'FolderMoveRefused')
      assert.strictEqual((yield* Effect.flip(move(work.id, release.id)))._tag, 'FolderMoveRefused', 'nor into a folder it holds')
      assert.strictEqual((yield* move(acme.id, home.id)).path, 'Home / Acme')
      assert.deepStrictEqual(yield* paths(kernel), ['Home', 'Home / Acme', 'Home / Acme / Release', 'Work'])
      yield* move(acme.id)
      assert.deepStrictEqual(yield* paths(kernel), ['Acme', 'Acme / Release', 'Home', 'Work'])
      const renamed = yield* kernel.invoke(foldersRename, { folder: acme.id, name: '  Acme Corp ' }).pipe(asAlice)
      assert.strictEqual(renamed.path, 'Acme Corp')
    }).pipe(Effect.provide(database)),
  )

  it.effect('deleting previews without the opt-in, and hands what the folder held to the one it was in', () =>
    Effect.gen(function* () {
      const kernel = yield* makeKernelWithBus([threadsPlugin])
      const work = yield* make(kernel, 'Work')
      const acme = yield* make(kernel, 'Acme', work.id)
      yield* make(kernel, 'Release', acme.id)
      const thread = yield* createThread(kernel)
      yield* kernel.invoke(foldersPlace, { thread: thread.id, folder: acme.id }).pipe(asAlice)

      const preview = yield* kernel.invoke(foldersDelete, { folder: acme.id }).pipe(asAlice)
      assert.deepStrictEqual(preview, { folder: acme.id, name: 'Acme', deleted: false, parent: work.id, threads: 1, folders: 1 })
      assert.deepStrictEqual(yield* paths(kernel), ['Work', 'Work / Acme', 'Work / Acme / Release'], 'a preview changes nothing')

      assert.isTrue((yield* kernel.invoke(foldersDelete, { folder: acme.id, confirm: true }).pipe(asAlice)).deleted)
      assert.deepStrictEqual(yield* paths(kernel), ['Work', 'Work / Release'])
      assert.deepStrictEqual((yield* listed(kernel)).placements, [{ thread: thread.id, folder: work.id, archived: false }])
      yield* kernel.invoke(foldersDelete, { folder: work.id, confirm: true }).pipe(asAlice)
      assert.deepStrictEqual(yield* paths(kernel), ['Release'])
      assert.deepStrictEqual((yield* listed(kernel)).placements, [], 'back at the top level')
      assert.strictEqual((yield* kernel.invoke(threadsGet, { thread: thread.id })).archivedAt, null, 'the thread itself stays')
    }).pipe(Effect.provide(database)),
  )

  it.effect('folders are one person’s own, and an agent uses those of the person it works for', () =>
    Effect.gen(function* () {
      const kernel = yield* makeKernelWithBus([threadsPlugin])
      const work = yield* make(kernel, 'Work')
      const thread = yield* createThread(kernel)

      assert.deepStrictEqual(yield* kernel.invoke(foldersList, {}).pipe(asBob), { folders: [], placements: [] })
      const refused = yield* Effect.flip(kernel.invoke(foldersPlace, { thread: thread.id, folder: work.id }).pipe(asBob))
      assert.strictEqual(refused._tag, 'FolderNotFound')
      assert.include(refused.hint, 'notre threads folders list')
      for (const attempt of [
        kernel.invoke(foldersRename, { folder: work.id, name: 'Mine' }).pipe(Effect.asVoid),
        kernel.invoke(foldersMove, { folder: work.id }).pipe(Effect.asVoid),
        kernel.invoke(foldersDelete, { folder: work.id, confirm: true }).pipe(Effect.asVoid),
        kernel.invoke(foldersCreate, { name: 'Inside', parent: work.id }).pipe(Effect.asVoid),
      ])
        assert.strictEqual((yield* Effect.flip(attempt.pipe(asBob)))._tag, 'FolderNotFound')

      // `agent` runs for alice.
      yield* kernel.invoke(foldersPlace, { thread: thread.id, folder: work.id }).pipe(withInvocation(agent))
      assert.deepStrictEqual((yield* listed(kernel)).placements, [{ thread: thread.id, folder: work.id, archived: false }])
      const missing = yield* Effect.flip(kernel.invoke(foldersPlace, { thread: 'nowhere', folder: work.id }).pipe(asAlice))
      assert.strictEqual(missing._tag, 'ThreadNotFound')
    }).pipe(Effect.provide(database)),
  )

  it.effect('a thread deleted for good leaves its folder', () =>
    Effect.gen(function* () {
      const kernel = yield* makeKernelWithBus([threadsPlugin])
      const work = yield* make(kernel, 'Work')
      const thread = yield* createThread(kernel)
      yield* kernel.invoke(foldersPlace, { thread: thread.id, folder: work.id }).pipe(asAlice)
      yield* kernel.invoke(threadsArchive, { thread: thread.id }).pipe(asAlice)
      yield* kernel.invoke(threadsDelete, { threads: [thread.id], confirm: true }).pipe(asAlice)
      assert.deepStrictEqual((yield* listed(kernel)).placements, [])
    }).pipe(Effect.provide(database)),
  )

  it.effect('an open list hears of its own reader’s changes only', () =>
    Effect.gen(function* () {
      const kernel = yield* makeKernelWithBus([threadsPlugin])
      // In process, opening the feed and delivering on it take turns of the scheduler and no time.
      const settle = Effect.repeat(Effect.yieldNow, { times: 50 })
      const follow = Effect.fnUntraced(function* (as: typeof alice) {
        const heard = yield* Queue.unbounded<unknown>()
        yield* kernel.stream(foldersChanges, {}).pipe(
          Stream.provideService(CurrentInvocation, as),
          Stream.runForEach(change => Queue.offer(heard, change)),
          Effect.forkScoped({ startImmediately: true }),
        )
        yield* settle

        return heard
      })
      const toBob = yield* follow(bob)
      const toAlice = yield* follow(alice)
      yield* make(kernel, 'Work')
      yield* Queue.take(toAlice)
      // Bob's own folder is a change behind alice's on the same feed: once it is heard, hers was passed over.
      yield* kernel.invoke(foldersCreate, { name: 'Home' }).pipe(asBob)
      yield* Queue.take(toBob)
      yield* settle
      assert.deepStrictEqual([yield* Queue.size(toAlice), yield* Queue.size(toBob)], [0, 0])
    }).pipe(Effect.provide(database)),
  )
})
