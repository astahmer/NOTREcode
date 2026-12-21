import { assert, describe, it } from '@effect/vitest'
import { contribute } from '@notrecode/kernel/contribution'
import { CurrentInvocation, withInvocation } from '@notrecode/kernel/invocation'
import { definePlugin } from '@notrecode/kernel/plugin'
import { Effect, Fiber, Queue, Stream } from 'effect'
import { fsList, fsMentions, fsReadText, fsWatch, fsWrite, workspaceRoot } from '../src/contracts.ts'
import { threadsGet, ThreadNotFound } from '@notrecode/threads/contracts'
import { agentIn, alice, workspace } from './harness.ts'

/**
 * The web file viewer's reads and its save (`plugins/tools-core/README.md`, dshfiles' `editor`): `fs.list`
 * draws one folder of the tree, `fs.readText` opens a file whole, and `fs.write` saves it back. The page carries no
 * thread of its own, so each names the thread whose workspace it shows; an agent's call keeps its own thread.
 */
describe('fs.list', () => {
  it.live('lists one folder, folders first, dims ignored entries and leaves VCS metadata out', () =>
    Effect.gen(function* () {
      const { kernel, fs, path, root } = yield* workspace({
        files: { 'b.ts': '', 'a.md': '', 'src/index.ts': '', 'dist/out.js': '', '.gitignore': 'dist/\n*.log\n', 'debug.log': '', 'node_modules/x/i.js': '' },
      })
      yield* fs.makeDirectory(path.join(root, '.jj'))
      const listed = yield* kernel.invoke(fsList, {})
      assert.strictEqual(listed.path, '.')
      assert.deepStrictEqual(
        listed.entries.map(entry => `${entry.kind}:${entry.name}${entry.ignored ? ' (ignored)' : ''}`),
        [
          'directory:dist (ignored)',
          'directory:node_modules (ignored)',
          'directory:src',
          'file:.gitignore',
          'file:a.md',
          'file:b.ts',
          'file:debug.log (ignored)',
        ],
      )
      assert.deepStrictEqual({ total: listed.total, truncated: listed.truncated }, { total: 7, truncated: false })
      const nested = yield* kernel.invoke(fsList, { path: 'src' })
      assert.deepStrictEqual(nested, { path: 'src', entries: [{ name: 'index.ts', kind: 'file', ignored: false }], total: 1, truncated: false })
      const file = yield* Effect.flip(kernel.invoke(fsList, { path: 'a.md' }))
      assert.strictEqual(file._tag, 'NotAFile')
      const outside = yield* Effect.flip(kernel.invoke(fsList, { path: '..' }))
      assert.strictEqual(outside._tag, 'PathOutsideWorkspace')
    }),
  )

  it.live('lists and reads in the named thread’s workspace for a call without a thread, never for an agent in another thread', () =>
    Effect.gen(function* () {
      const other = yield* workspace({ files: { 'only-b.txt': 'from b' } })
      const main = yield* other.fs.makeTempDirectoryScoped({ prefix: 'tools-core-main-' })
      const perThread = definePlugin({
        id: 'per-thread-root',
        version: '1.0.0',
        setup: Effect.succeed([
          contribute(workspaceRoot).impl({
            name: 'per-thread',
            strength: 'normal',
            run: () => Effect.map(CurrentInvocation, invocation => ({ root: invocation.scope.thread === 'thread-b' ? other.root : main })),
          }),
        ]),
      })
      const { kernel } = yield* workspace({ plugins: [perThread], root: main })
      const listed = yield* kernel.invoke(fsList, { thread: 'thread-b' }).pipe(withInvocation(alice))
      assert.deepStrictEqual(
        listed.entries.map(entry => entry.name),
        ['only-b.txt'],
      )
      const read = yield* kernel.invoke(fsReadText, { path: 'only-b.txt', thread: 'thread-b' }).pipe(withInvocation(alice))
      assert.strictEqual(read.text, 'from b')
      const agent = yield* kernel.invoke(fsList, { thread: 'thread-b' }).pipe(withInvocation(agentIn('thread-a')))
      assert.deepStrictEqual(agent.entries, [])
    }),
  )

  // A thread started in another project, with no per-thread workspace: the page's Files names only the thread, and the
  // default root reads the project from the thread's record instead of showing the installation's checkout.
  it.live('lists the named thread’s project for a page call, over the server project its scope carries', () =>
    Effect.gen(function* () {
      const other = yield* workspace({ files: { 'only-project.txt': '' } })
      const main = yield* other.fs.makeTempDirectoryScoped({ prefix: 'tools-core-main-' })
      yield* other.fs.writeFileString(other.path.join(main, 'only-main.txt'), '')
      const threads = definePlugin({
        id: 'threads-record',
        version: '1.0.0',
        operations: [threadsGet],
        setup: Effect.succeed([
          contribute(threadsGet).impl({
            name: 'record',
            run: ({ thread }) =>
              thread === 'thread-b'
                ? Effect.succeed({
                    id: thread,
                    title: 'b',
                    project: other.root,
                    createdBy: { id: 'alice', kind: 'human' as const, installation: null },
                    createdAt: 0,
                    updatedAt: 0,
                    archivedAt: null,
                    forkedFrom: null,
                    importedFrom: null,
                  })
                : Effect.fail(new ThreadNotFound({ thread, hint: 'notre threads list' })),
          }),
        ]),
      })
      const { kernel } = yield* workspace({ plugins: [threads], root: main })
      const listed = yield* kernel.invoke(fsList, { thread: 'thread-b' }).pipe(withInvocation(alice))
      assert.deepStrictEqual(
        listed.entries.map(entry => entry.name),
        ['only-project.txt'],
      )
      // The shared server's page carries the server's own project in its scope: the thread's still wins.
      const page = { ...alice, scope: { project: main } }
      const fromPage = yield* kernel.invoke(fsList, { thread: 'thread-b' }).pipe(withInvocation(page))
      assert.deepStrictEqual(
        fromPage.entries.map(entry => entry.name),
        ['only-project.txt'],
      )
      const unknown = yield* kernel.invoke(fsList, { thread: 'thread-x' }).pipe(withInvocation(alice))
      assert.deepStrictEqual(
        unknown.entries.map(entry => entry.name),
        ['only-main.txt'],
      )
    }),
  )

  // The Files panel's Go to file ranks the paths of the panel's thread's checkout, not the installation's default one.
  it.live('ranks paths in the named thread’s workspace for a call without a thread, never for an agent in another thread', () =>
    Effect.gen(function* () {
      const other = yield* workspace({ files: { 'src/only-b.ts': '' } })
      const main = yield* other.fs.makeTempDirectoryScoped({ prefix: 'tools-core-main-' })
      yield* other.fs.writeFileString(other.path.join(main, 'only-main.ts'), '')
      const perThread = definePlugin({
        id: 'per-thread-root',
        version: '1.0.0',
        setup: Effect.succeed([
          contribute(workspaceRoot).impl({
            name: 'per-thread',
            strength: 'normal',
            run: () => Effect.map(CurrentInvocation, invocation => ({ root: invocation.scope.thread === 'thread-b' ? other.root : main })),
          }),
        ]),
      })
      const { kernel } = yield* workspace({ plugins: [perThread], root: main })
      const page = yield* kernel.invoke(fsMentions, { query: 'only', thread: 'thread-b' }).pipe(withInvocation(alice))
      assert.deepStrictEqual(page.paths, ['src/only-b.ts'])
      const agent = yield* kernel.invoke(fsMentions, { query: 'only', thread: 'thread-b' }).pipe(withInvocation(agentIn('thread-a')))
      assert.deepStrictEqual(agent.paths, ['only-main.ts'])
    }),
  )
})

describe('fs.readText and fs.write from the page', () => {
  it.live('opens a file whole and saves it back, refusing a save over a change made since the read', () =>
    Effect.gen(function* () {
      const { kernel, fs, path, root } = yield* workspace({ files: { 'notes.md': '1: not a line number\nsecond\n' } })
      const opened = yield* kernel.invoke(fsReadText, { path: 'notes.md' }).pipe(withInvocation(alice))
      assert.strictEqual(opened.text, '1: not a line number\nsecond\n')
      assert.strictEqual(opened.bytes, 28)
      assert.isNotNull(opened.modifiedAt)
      const saved = yield* kernel.invoke(fsWrite, { path: 'notes.md', content: 'edited\n' }).pipe(withInvocation(alice))
      assert.strictEqual(saved.created, false)
      // Someone else (an agent turn) changes the file after the page read it: the next save refuses instead of losing it.
      yield* fs.writeFileString(path.join(root, 'notes.md'), 'agent wrote this, a longer line\n')
      const stale = yield* Effect.flip(kernel.invoke(fsWrite, { path: 'notes.md', content: 'mine\n' }).pipe(withInvocation(alice)))
      assert.isTrue(stale._tag === 'FileNotRead' && stale.reason === 'changed-since-read')
      const binary = yield* Effect.flip(kernel.invoke(fsReadText, { path: 'blob.bin' }))
      assert.strictEqual(binary._tag, 'FileNotFound')
      yield* fs.writeFile(path.join(root, 'blob.bin'), new Uint8Array([1, 0, 2]))
      const refused = yield* Effect.flip(kernel.invoke(fsReadText, { path: 'blob.bin' }))
      assert.strictEqual(refused._tag, 'BinaryFile')
    }),
  )

  it.live('a page read never hands the named thread’s agent a receipt for a blind write', () =>
    Effect.gen(function* () {
      const { kernel } = yield* workspace({ files: { 'shared.md': 'one\n' } })
      yield* kernel.invoke(fsReadText, { path: 'shared.md', thread: 'thread-a' }).pipe(withInvocation(alice))
      const agent = yield* Effect.flip(kernel.invoke(fsWrite, { path: 'shared.md', content: 'blind\n' }).pipe(withInvocation(agentIn('thread-a'))))
      assert.isTrue(agent._tag === 'FileNotRead' && agent.reason === 'never-read')
    }),
  )
})

/**
 * `fs.watch` is the Files panel's live refresh (VS Code reloads a file an agent or a build changed under it): one file or
 * one folder, `Ready` once the watcher is installed, then one `Changed` per change. A file is watched through its folder,
 * so a save by rename (most editors write a temporary file and move it over) still reports.
 */
describe('fs.watch', () => {
  it.live('reports a change to the watched file, and a new entry in a watched folder, each after Ready', () =>
    Effect.gen(function* () {
      const { kernel, fs, path, root } = yield* workspace({ files: { 'src/a.ts': 'one', 'src/b.ts': 'other' } })
      const events = yield* Queue.unbounded<string>()
      const watchInto = (watched: string) =>
        kernel.stream(fsWatch, { path: watched }).pipe(
          Stream.runForEach(event => Queue.offer(events, `${watched} ${event._tag}`)),
          Effect.forkScoped,
        )
      const file = yield* watchInto('src/a.ts')
      assert.strictEqual(yield* Queue.take(events), 'src/a.ts Ready')
      yield* fs.writeFileString(path.join(root, 'src/b.ts'), 'not watched')
      yield* fs.writeFileString(path.join(root, 'src/a.ts.tmp'), 'two')
      yield* fs.rename(path.join(root, 'src/a.ts.tmp'), path.join(root, 'src/a.ts'))
      assert.strictEqual(yield* Queue.take(events), 'src/a.ts Changed')
      yield* Fiber.interrupt(file)
      yield* Queue.clear(events)
      yield* watchInto('src')
      assert.strictEqual(yield* Queue.take(events), 'src Ready')
      yield* fs.writeFileString(path.join(root, 'src/c.ts'), 'new')
      assert.strictEqual(yield* Queue.take(events), 'src Changed')
      const missing = yield* Effect.flip(kernel.stream(fsWatch, { path: 'gone.ts' }).pipe(Stream.runDrain))
      assert.strictEqual(missing._tag, 'FileNotFound')
    }).pipe(Effect.scoped),
  )
})
