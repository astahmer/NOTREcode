import * as NodeServices from '@effect/platform-node/NodeServices'
import { assert, describe, it } from '@effect/vitest'
import { contribute } from '@notrecode/kernel/contribution'
import { makeKernel } from '@notrecode/kernel/kernel'
import { defineOperation } from '@notrecode/kernel/operation'
import { definePlugin } from '@notrecode/kernel/plugin'
import { SqlitePlatform } from '@notrecode/storage/platform-sqlite'
import { Effect, FileSystem, Path, Schema, Stream } from 'effect'
import { ChildProcess, ChildProcessSpawner } from 'effect/process'
import { workstreamBoard, workstreamLink } from '../src/contracts.ts'
import { workstreamPlugin } from '../src/plugin.ts'
import { WorkstreamRepo } from '../src/repo.ts'
import { makeScratchRepository } from './work-fixture.ts'

/**
 * The board gives a built row its place in the landing queue by the bookmark its thread's workspace stands on. Asked thread
 * by thread, that was three jj processes for each built thread at every read of the board: 1,669 inspections in one hour
 * with one page open (2026-12-24). The claim is a number of processes, not a time.
 */

const landingQueue = defineOperation({
  id: 'landing.queue',
  kind: 'query',
  description: 'The fleet queue with one line.',
  input: Schema.Struct({}),
  output: Schema.Struct({
    entries: Schema.Array(Schema.Struct({ bookmark: Schema.String, position: Schema.Int, status: Schema.String })),
    open: Schema.Array(Schema.Struct({ seq: Schema.Int, thread: Schema.NullOr(Schema.String) })),
  }),
})
const inspection = defineOperation({
  id: 'workspaces.forgeInspection',
  kind: 'query',
  description: 'The bookmark of a workspace.',
  input: Schema.Struct({ thread: Schema.String }),
  output: Schema.Struct({ branch: Schema.NullOr(Schema.String) }),
})

const workspaceRecords = defineOperation({
  id: 'workspaces.list',
  kind: 'query',
  description: 'The recorded workspaces.',
  input: Schema.Struct({}),
  output: Schema.Array(Schema.Struct({ thread: Schema.String, name: Schema.String })),
})

const builtThreads = 50

/** Runs the real jj in a folder: what it printed, and its exit code for a command that may refuse. */
const jjRunner = Effect.gen(function* () {
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner
  const run = (cwd: string, ...args: ReadonlyArray<string>) =>
    Effect.scoped(
      Effect.gen(function* () {
        const handle = yield* spawner.spawn(ChildProcess.make('jj', args, { cwd, stdin: 'ignore', extendEnv: true }))
        const [printed, said] = yield* Effect.all([Stream.mkString(Stream.decodeText(handle.stdout)), Stream.mkString(Stream.decodeText(handle.stderr))], {
          concurrency: 2,
        })
        assert.strictEqual(Number(yield* handle.exitCode), 0, `jj ${args.join(' ')}: ${said}`)

        return printed.trim()
      }),
    )

  return run
})

describe('the landing places of a board', () => {
  it.effect('fifty built threads start as many jj processes as one', () =>
    Effect.gen(function* () {
      const scratch = yield* makeScratchRepository({
        'asks.md': [
          '---',
          'work: workstream',
          'id: ws102030',
          '---',
          '# Asks',
          '',
          '- [ ] Fold the diff ^cccc0001 state:built seen:#1 owner:agent',
          '- [ ] Name the tabs ^cccc0002 state:built seen:#2 owner:agent',
          '',
        ],
      })
      const fs = yield* FileSystem.FileSystem
      const path = yield* Path.Path
      const spawner = yield* ChildProcessSpawner.ChildProcessSpawner
      const workspace = path.join(yield* fs.makeTempDirectoryScoped(), 'thread-t0')
      const jj = yield* jjRunner
      yield* jj(scratch.root, 'workspace', 'add', '--name', 'thread-t0', '-r', 'main', workspace)
      yield* jj(workspace, 'commit', '-m', 'feat: the tabs have names')
      yield* jj(workspace, 'bookmark', 'create', 'l-tabs', '-r', '@-')

      let started = 0
      const inspected: Array<string> = []
      const counting = ChildProcessSpawner.ChildProcessSpawner.of({
        ...spawner,
        spawn: command =>
          Effect.suspend(() => {
            started++
            return spawner.spawn(command)
          }),
      })
      const fleet = definePlugin({
        id: 'fleet-stand-in',
        version: '1.0.0',
        operations: [landingQueue, inspection],
        setup: Effect.succeed([
          contribute(landingQueue).impl({
            name: 'base',
            strength: 'default',
            run: () => Effect.succeed({ entries: [{ bookmark: 'l-tabs', position: 2, status: 'waiting' }], open: [] }),
          }),
          contribute(inspection).impl({
            name: 'base',
            strength: 'default',
            run: input =>
              Effect.sync(() => {
                inspected.push(input.thread)
                return { branch: input.thread === 't0' ? 'l-tabs' : null }
              }),
          }),
        ]),
      })
      yield* Effect.gen(function* () {
        const kernel = yield* makeKernel([fleet, workstreamPlugin()])
        const read = Effect.gen(function* () {
          started = 0
          const board = yield* kernel.invoke(workstreamBoard, { roots: [scratch.root], changelog: false, waitMs: 30_000 })
          assert.strictEqual(board.projects[0]?.commits, 'current', 'the count includes the completed refresh')

          return { started, places: Object.fromEntries(board.rows.filter(row => row.id.startsWith('cccc')).map(row => [row.id, row.queue])) }
        })
        yield* kernel.invoke(workstreamLink, { threadId: 't0', root: scratch.root, nodes: ['cccc0002'] })
        // Warm the trunk cache, then move the operation heads before each count without changing the queued workspace.
        yield* read
        yield* jj(scratch.root, 'bookmark', 'create', 'measure-one', '-r', 'base')
        const one = yield* read
        yield* Effect.forEach(
          Array.from({ length: builtThreads - 1 }, (_, index) => `t${String(index + 1)}`),
          threadId => kernel.invoke(workstreamLink, { threadId, root: scratch.root, nodes: ['cccc0001'] }),
        )
        yield* jj(scratch.root, 'bookmark', 'create', 'measure-fifty', '-r', 'base')
        const fifty = yield* read
        assert.strictEqual((yield* read).started, 0, 'an unchanged board starts no process')

        assert.deepStrictEqual(fifty.places, { cccc0001: null, cccc0002: { position: 2, status: 'waiting' } }, 'only the queued thread has a place')
        assert.deepStrictEqual(inspected, [], 'no workspace is asked by itself')
        assert.isAbove(one.started, 0, 'the processes are counted')
        assert.strictEqual(fifty.started, one.started, 'the number of processes does not grow with the threads')
      }).pipe(Effect.provide(SqlitePlatform.node({ filename: scratch.database })), Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, counting))
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  )

  it.effect('a thread in a workspace made ahead has its place by the name its record holds', () =>
    Effect.gen(function* () {
      const scratch = yield* makeScratchRepository({
        'asks.md': ['---', 'work: workstream', 'id: ws102030', '---', '# Asks', '', '- [ ] Name the tabs ^cccc0002 state:built seen:#2 owner:agent', ''],
      })
      const fs = yield* FileSystem.FileSystem
      const path = yield* Path.Path
      const jj = yield* jjRunner
      const workspace = path.join(yield* fs.makeTempDirectoryScoped(), 'thread-pool-1a2b3c4d')
      yield* jj(scratch.root, 'workspace', 'add', '--name', 'thread-pool-1a2b3c4d', '-r', 'main', workspace)
      yield* jj(workspace, 'commit', '-m', 'feat: the tabs have names')
      yield* jj(workspace, 'bookmark', 'create', 'l-tabs', '-r', '@-')
      const records = definePlugin({
        id: 'records-stand-in',
        version: '1.0.0',
        operations: [landingQueue, workspaceRecords],
        setup: Effect.succeed([
          contribute(landingQueue).impl({
            name: 'base',
            run: () => Effect.succeed({ entries: [{ bookmark: 'l-tabs', position: 2, status: 'waiting' }], open: [] }),
          }),
          contribute(workspaceRecords).impl({ name: 'base', run: () => Effect.succeed([{ thread: 't0', name: 'thread-pool-1a2b3c4d' }]) }),
        ]),
      })
      yield* Effect.gen(function* () {
        const kernel = yield* makeKernel([records, workstreamPlugin()])
        yield* kernel.invoke(workstreamLink, { threadId: 't0', root: scratch.root, nodes: ['cccc0002'] })
        const board = yield* kernel.invoke(workstreamBoard, { roots: [scratch.root], changelog: false, waitMs: 30_000 })
        assert.deepStrictEqual(board.rows.find(row => row.id === 'cccc0002')?.queue, { position: 2, status: 'waiting' })
      }).pipe(Effect.provide(SqlitePlatform.node({ filename: scratch.database })))
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  )

  it.effect(
    'one read names the bookmark each workspace would name for itself',
    () =>
      Effect.gen(function* () {
        const scratch = yield* makeScratchRepository()
        const fs = yield* FileSystem.FileSystem
        const path = yield* Path.Path
        const jj = yield* jjRunner
        const folder = yield* fs.makeTempDirectoryScoped()
        const at = (name: string) => path.join(folder, name)
        const here = ['--ignore-working-copy', '--allow-backwards'] as const
        yield* Effect.forEach(['unsaved', 'conflicted', 'moved', 'two', 'none', 'deleted', 'forgotten'], name =>
          Effect.gen(function* () {
            yield* jj(scratch.root, 'workspace', 'add', '--name', name, '-r', 'main', at(name))
            yield* fs.writeFileString(path.join(at(name), 'note.txt'), name)
            yield* jj(at(name), 'commit', '-m', `feat: ${name}`)
            if (name !== 'none') yield* jj(at(name), 'bookmark', 'create', `l-${name}`, '-r', '@-')
          }),
        )
        yield* jj(at('two'), 'bookmark', 'create', 'l-second', '-r', '@-')
        yield* jj(scratch.root, 'bookmark', 'set', 'l-moved', '-r', 'base', ...here)
        // Two changes of one bookmark that start from the same operation leave it in conflict, off the workspace's commit.
        const before = yield* jj(scratch.root, 'op', 'log', '--no-graph', '-n1', '-T', 'id.short()', '--ignore-working-copy')
        yield* jj(scratch.root, 'bookmark', 'set', 'l-conflicted', '-r', 'base', ...here)
        yield* jj(scratch.root, '--at-op', before, 'bookmark', 'set', 'l-conflicted', '-r', 'main', ...here)
        yield* fs.writeFileString(path.join(at('unsaved'), 'later.txt'), 'an edit jj has not saved')
        yield* jj(scratch.root, 'workspace', 'forget', 'forgotten')

        const found = yield* WorkstreamRepo.workspaceBookmarks({ root: scratch.root, unmoved: WorkstreamRepo.makeUnmovedJj() })
        const alone = yield* Effect.forEach(['unsaved', 'conflicted', 'moved', 'two', 'none', 'deleted'], name =>
          Effect.gen(function* () {
            // What `workspaces.forgeInspection` runs, the read that saves the working copy first.
            yield* jj(at(name), 'log', '--no-graph', '-r', '@', '-T', 'empty')
            const names = [...new Set((yield* jj(at(name), 'bookmark', 'list', '-r', '@-', '-T', 'name ++ "\\n"')).split('\n').filter(each => each !== ''))]

            return [name, names.length === 1 ? (names[0] ?? null) : null] as const
          }),
        )
        const expected = { unsaved: 'l-unsaved', conflicted: null, moved: null, two: null, none: null, deleted: 'l-deleted' }
        assert.deepStrictEqual(Object.fromEntries(alone), expected, 'each workspace asked by itself')
        assert.deepStrictEqual(Object.fromEntries(alone.map(([name]) => [name, found.get(name)])), expected, 'the one read')
        assert.isFalse(found.has('forgotten'), 'a workspace jj no longer knows has no bookmark')

        // The change still waits in the landing queue when only the folder is gone, so its row keeps its place.
        yield* fs.remove(at('deleted'), { recursive: true })
        assert.strictEqual(
          (yield* WorkstreamRepo.workspaceBookmarks({ root: scratch.root, unmoved: WorkstreamRepo.makeUnmovedJj() })).get('deleted'),
          'l-deleted',
        )
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
    // About fifty real jj commands one after the other: 8 s on a loaded fleet host for the first two thirds of them.
    30_000,
  )
})
