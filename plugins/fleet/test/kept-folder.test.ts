import { assert, describe, it } from '@effect/vitest'
import { makeKernel } from '@notrecode/kernel/kernel'
import { ShellJobs, toolsCorePlugin, Workspace } from '@notrecode/tools-core'
import { Deferred, Effect, Fiber, FileSystem, Layer, Option, Path, PubSub, Schedule } from 'effect'
import { Digest } from 'effect/crypto'
import { fleetEnroll, fleetHandover, fleetPlugin, fleetRun } from '../src/index.ts'
import { KeptFolders, type KeptTarget } from '../src/kept-folder.ts'
import type { FileEntry } from '../src/protocol.ts'
import { makeTestCoordinator } from '../src/testing.ts'
import { joinWorker } from '../src/worker-main.ts'
import { live, startCluster } from './cluster.ts'

/** Shell starts on a loaded host: the claim is what the folder holds, not how fast. */
const deadline = 30_000

/** A workspace of `files`, with one worker and a run that answers the trimmed output of its command there. */
const started = Effect.fn('kept folder fixture')(function* (files: Readonly<Record<string, string>>, options: { readonly keepRunDirectories?: boolean } = {}) {
  const fs = yield* FileSystem.FileSystem
  const path = yield* Path.Path
  const cluster = yield* startCluster({ workers: 1, slots: 2, ...options })
  const workspace = yield* fs.makeTempDirectoryScoped({ prefix: 'notrecode-kept-' })
  const put = (file: string, content: string) =>
    Effect.andThen(fs.makeDirectory(path.dirname(path.join(workspace, file)), { recursive: true }), fs.writeFileString(path.join(workspace, file), content))
  yield* Effect.forEach(Object.entries(files), ([file, content]) => put(file, content), { discard: true })
  const run = (command: string, input: { readonly fresh?: boolean } = {}) =>
    Effect.map(cluster.kernel.invoke(fleetRun, { workspace, command, placement: 'remote', ...input }), ran => ran.result.stdout.trim())

  return { fs, path, cluster, workspace, put, run }
})

describe('the folder a worker keeps for a workspace', () => {
  it.live(
    'the next command gets the workspace as it is now, in the same folder, with its node_modules',
    () =>
      live(
        Effect.gen(function* () {
          const { fs, path, workspace, put, run } = yield* started({ 'a.txt': 'one', 'b.txt': 'two', 'old/c.txt': 'three' })
          const first = yield* run('mkdir -p node_modules/dep && echo installed > node_modules/dep/index.js && pwd')
          yield* put('a.txt', 'changed')
          yield* put('new/d.txt', 'four')
          yield* fs.remove(path.join(workspace, 'old'), { recursive: true })
          const second = yield* run('pwd; cat a.txt b.txt new/d.txt node_modules/dep/index.js; echo; ls')

          assert.strictEqual(second, `${first}\nchangedtwofourinstalled\n\na.txt\nb.txt\nnew\nnode_modules`)
        }),
      ),
    deadline,
  )

  it.live(
    'a file deleted or renamed in the workspace is gone from the folder, also when a folder takes its name',
    () =>
      live(
        Effect.gen(function* () {
          const { fs, path, workspace, put, run } = yield* started({ 'gone.txt': 'gone', 'old.txt': 'moved', 'src/deep/a.txt': 'a', name: 'file' })
          yield* run('true')
          yield* fs.remove(path.join(workspace, 'gone.txt'))
          yield* fs.rename(path.join(workspace, 'old.txt'), path.join(workspace, 'new.txt'))
          yield* fs.rename(path.join(workspace, 'src'), path.join(workspace, 'lib'))
          yield* fs.remove(path.join(workspace, 'name'))
          yield* put('name/inside.txt', 'inside')

          assert.strictEqual(
            yield* run('find . -type f | sort; cat new.txt lib/deep/a.txt name/inside.txt; test -e src || echo; test -e src || echo no src'),
            './lib/deep/a.txt\n./name/inside.txt\n./new.txt\nmovedainside\nno src',
          )
        }),
      ),
    deadline,
  )

  it.live(
    'what a command edits, replaces, creates or deletes is undone before the next one',
    () =>
      live(
        Effect.gen(function* () {
          const { run } = yield* started({ 'a.txt': 'one', 'b.txt': 'two', 'src/c.txt': 'three', 'src/d.txt': 'four' })
          yield* run('echo edited > a.txt; ln -sf a.txt b.txt; rm -r src; echo file > src; mkdir -p out/deep; echo SECRET > .env; echo x > out/deep/x')

          assert.strictEqual(
            yield* run('cat a.txt b.txt src/c.txt src/d.txt; echo; test -L b.txt || echo plain; ls -A'),
            'onetwothreefour\nplain\na.txt\nb.txt\nsrc',
          )
        }),
      ),
    deadline,
  )

  it.live(
    'a command that asks for a fresh copy sees nothing of the kept folder',
    () =>
      live(
        Effect.gen(function* () {
          const { run } = yield* started({ 'a.txt': 'one' })
          yield* run('mkdir node_modules && echo kept > node_modules/x')

          assert.strictEqual(yield* run('ls -A', { fresh: true }), 'a.txt')
          assert.strictEqual(yield* run('cat node_modules/x'), 'kept')
        }),
      ),
    deadline,
  )

  it.live(
    'a second command of the same workspace runs in a copy of its own while the first is still in the folder',
    () =>
      live(
        Effect.gen(function* () {
          const { fs, path, workspace, run } = yield* started({ 'a.txt': 'one' })
          const outside = yield* fs.makeTempDirectoryScoped({ prefix: 'notrecode-kept-signal-' })
          const go = path.join(outside, 'go')
          const here = path.join(outside, 'here')
          const long = yield* Effect.forkScoped(run(`pwd; touch ${here}; until [ -e ${go} ]; do sleep 0.05; done`))
          yield* fs.exists(here).pipe(Effect.repeat({ until: found => found }))
          const other = yield* run('pwd; cat a.txt')
          yield* fs.writeFileString(go, '')
          const folder = yield* Fiber.join(long)

          assert.isTrue(other.endsWith('one'))
          assert.notInclude(other, folder)
          assert.isFalse(folder.startsWith(workspace))
        }),
      ),
    deadline,
  )

  it.live(
    'a changed or removed lockfile takes the installs below it along, and no others',
    () =>
      live(
        Effect.gen(function* () {
          const { fs, path, workspace, put, run } = yield* started({
            'pnpm-lock.yaml': 'v1',
            'package.json': '{}',
            'packages/a/package.json': '{}',
            'other/yarn.lock': 'v1',
          })
          const install = 'for at in . packages/a other; do mkdir -p $at/node_modules; echo old > $at/node_modules/x; done'
          const installed = 'find . -name x | sort'
          yield* run(install)
          yield* put('package.json', '{ "name": "a" }')
          assert.strictEqual(yield* run(installed), './node_modules/x\n./other/node_modules/x\n./packages/a/node_modules/x')

          yield* put('other/yarn.lock', 'v2')
          assert.strictEqual(yield* run(installed), './node_modules/x\n./packages/a/node_modules/x')

          yield* put('pnpm-lock.yaml', 'v2')
          assert.strictEqual(yield* run(installed), '')

          yield* run(install)
          yield* fs.remove(path.join(workspace, 'pnpm-lock.yaml'))
          assert.strictEqual(yield* run(installed), '')
        }),
      ),
    deadline,
  )

  it.live(
    'an install that changed the lockfile in the folder goes with that change',
    () =>
      live(
        Effect.gen(function* () {
          const { run } = yield* started({ 'pnpm-lock.yaml': 'v1' })
          yield* run('mkdir node_modules; echo added > node_modules/x; echo v2 > pnpm-lock.yaml')

          assert.strictEqual(yield* run('cat pnpm-lock.yaml; echo; ls -A'), 'v1\npnpm-lock.yaml')
        }),
      ),
    deadline,
  )

  it.live(
    'two workspaces at once each get their own files, first and second time',
    () =>
      live(
        Effect.gen(function* () {
          const { fs, path, cluster, put, run } = yield* started({ 'a.txt': 'one', 'only-here.txt': '' })
          const other = yield* fs.makeTempDirectoryScoped({ prefix: 'notrecode-kept-other-' })
          const signals = yield* fs.makeTempDirectoryScoped({ prefix: 'notrecode-kept-signal-' })
          const putOther = (content: string) => fs.writeFileString(path.join(other, 'a.txt'), content)
          const runOther = (command: string) =>
            Effect.map(cluster.kernel.invoke(fleetRun, { workspace: other, command, placement: 'remote' }), ran => ran.result.stdout.trim())
          // Each command waits for the other to be inside its folder, so the two always overlap.
          const both = (round: string) => {
            const meet = (mine: string, theirs: string) =>
              `touch ${path.join(signals, round + mine)}; until [ -e ${path.join(signals, round + theirs)} ]; do sleep 0.05; done; pwd; cat a.txt; echo; ls`
            return Effect.all([run(meet('a', 'b')), runOther(meet('b', 'a'))], { concurrency: 2 })
          }
          yield* putOther('two')
          const [first, second] = yield* both('1')
          yield* put('a.txt', 'three')
          yield* putOther('four')
          const [third, fourth] = yield* both('2')
          const folderOf = (output: string) => output.split('\n')[0]
          const seen = (output: string) => output.split('\n').slice(1)

          assert.deepStrictEqual([first, second, third, fourth].map(seen), [
            ['one', 'a.txt', 'only-here.txt'],
            ['two', 'a.txt'],
            ['three', 'a.txt', 'only-here.txt'],
            ['four', 'a.txt'],
          ])
          assert.deepStrictEqual([folderOf(third), folderOf(fourth)], [folderOf(first), folderOf(second)])
          assert.notStrictEqual(folderOf(first), folderOf(second))
        }),
      ),
    deadline,
  )

  it.live(
    'the next command sends only the content that changed',
    () =>
      live(
        Effect.gen(function* () {
          const { cluster, put, run } = yield* started({ 'a.txt': 'one', 'b.txt': 'a longer second file' })
          const events = yield* PubSub.subscribe(cluster.coordinator.events)
          const sent = PubSub.take(events).pipe(
            Effect.repeat({ until: event => event._tag === 'SnapshotSynced' }),
            Effect.map(event => (event._tag === 'SnapshotSynced' ? [event.blobs, event.bytes] : [])),
          )
          yield* run('true')
          const first = yield* sent
          yield* put('a.txt', 'four')
          yield* run('true')
          const changed = yield* sent
          yield* run('true')

          assert.deepStrictEqual(
            [first, changed, yield* sent],
            [
              [2, 23],
              [1, 4],
              [0, 0],
            ],
          )
        }),
      ),
    deadline,
  )

  it.live(
    'a process a command left in the background is ended before the folder is used again',
    () =>
      live(
        Effect.gen(function* () {
          const { run } = yield* started({ 'a.txt': 'one' })
          const left = yield* run('sleep 600 > /dev/null 2>&1 & echo $!')

          assert.match(left, /^\d+$/u)
          assert.strictEqual(yield* run(`kill -0 ${left} 2> /dev/null && echo alive || echo gone`), 'gone')
        }),
      ),
    deadline,
  )

  it.live(
    'a worker that comes back to another coordinator still has the folder, and gets the workspace as it is now',
    () =>
      live(
        Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem
          const path = yield* Path.Path
          const root = yield* fs.makeTempDirectoryScoped({ prefix: 'notrecode-kept-handover-' })
          const workspace = path.join(root, 'workspace')
          yield* fs.makeDirectory(workspace)
          yield* fs.writeFileString(path.join(workspace, 'a.txt'), 'one')
          const timing = { leaseTtlMs: 10_000, heartbeatMs: 1_000, rejoinFile: path.join(root, 'data', 'fleet', 'rejoin-tokens.json') }
          const first = yield* makeTestCoordinator(timing)
          const second = yield* makeTestCoordinator({ ...timing, port: Number(new URL(first.url).port) })
          const setup = yield* Layer.build(Layer.merge(Workspace.layer(root), ShellJobs.layer))
          const kernelOf = (coordinator: typeof first) => makeKernel([toolsCorePlugin(), fleetPlugin({ coordinator })]).pipe(Effect.provide(setup))
          const before = yield* kernelOf(first)
          const after = yield* kernelOf(second)
          const enrollment = yield* before.invoke(fleetEnroll, { workerId: 'w1' })
          yield* Effect.forkScoped(
            joinWorker(
              { url: enrollment.url, token: enrollment.token, workerId: 'w1', home: path.join(root, 'worker') },
              { onStatus: () => Effect.void, reconnect: Schedule.spaced('10 millis') },
            ),
          )
          yield* first.awaitWorkers(1)
          const run = (kernel: typeof before, command: string) =>
            Effect.map(kernel.invoke(fleetRun, { workspace, command, placement: 'remote' }), ran => ran.result.stdout.trim())
          const folder = yield* run(before, 'mkdir node_modules && echo installed > node_modules/x && pwd')
          yield* before.invoke(fleetHandover, { timeoutMs: 5_000 })
          yield* second.awaitWorkers(1)
          yield* fs.writeFileString(path.join(workspace, 'a.txt'), 'changed')

          assert.strictEqual(yield* run(after, 'pwd; cat node_modules/x a.txt'), `${folder}\ninstalled\nchanged`)
        }),
      ),
    deadline,
  )

  it.live(
    'a worker that keeps no folders runs a changed workspace in a new copy',
    () =>
      live(
        Effect.gen(function* () {
          const { put, run } = yield* started({ 'a.txt': 'one' }, { keepRunDirectories: true })
          yield* run('mkdir node_modules')
          yield* put('a.txt', 'changed')

          assert.strictEqual(yield* run('cat a.txt; echo; ls'), 'changed\na.txt')
        }),
      ),
    deadline,
  )
})

/** The worker's side alone: folders over blobs this test writes, and one command that is an effect. */
const folders = Effect.fn('kept folders alone')(function* (
  options: { readonly maxFolders?: number; readonly beforeCopy?: (blob: string) => Effect.Effect<void> } = {},
) {
  const fs = yield* FileSystem.FileSystem
  const path = yield* Path.Path
  const digest = yield* Digest.Digest
  const homeDirectory = yield* fs.makeTempDirectoryScoped({ prefix: 'notrecode-kept-home-' })
  const blobDirectory = path.join(homeDirectory, 'blobs')
  yield* fs.makeDirectory(blobDirectory)
  const { beforeCopy = () => Effect.void, maxFolders } = options
  // The real file system, with a point where a test can stop an update between two files, and a count of two calls.
  const calls = { makeDirectory: 0, remove: 0 }
  const stoppable: FileSystem.FileSystem = {
    ...fs,
    copyFile: (from, to) => Effect.andThen(beforeCopy(path.basename(from)), fs.copyFile(from, to)),
    makeDirectory: (target, input) => Effect.suspend(() => ((calls.makeDirectory += 1), fs.makeDirectory(target, input))),
    remove: (target, input) => Effect.suspend(() => ((calls.remove += 1), fs.remove(target, input))),
  }
  const kept = yield* KeptFolders.make({ homeDirectory, blobDirectory, maxFolders }).pipe(Effect.provideService(FileSystem.FileSystem, stoppable))
  const entry = Effect.fnUntraced(function* (file: string, content: string) {
    const bytes = new TextEncoder().encode(content)
    const hash = yield* digest.digestHex(Digest.sha256, bytes)
    yield* fs.writeFile(path.join(blobDirectory, hash), bytes)

    return { path: file, hash, size: bytes.length } satisfies FileEntry
  })
  const use = <A, E, R>(folder: string, target: KeptTarget, program: (directory: string) => Effect.Effect<A, E, R>) =>
    kept.use({ folder, target, settled: Effect.void, program, answer: () => Effect.void })

  return { fs, path, homeDirectory, blobDirectory, entry, use, calls }
})

const whole = (snapshotId: string, manifest: ReadonlyArray<FileEntry>): KeptTarget => ({ _tag: 'Whole', snapshotId, manifest })

describe('kept folders on the worker', () => {
  it.live('a difference from a snapshot the folder does not hold is refused, and its command does not run', () =>
    live(
      Effect.gen(function* () {
        const { entry, use } = yield* folders()
        const a = yield* entry('a.txt', 'one')
        let ran = 0
        const program = () => Effect.sync(() => (ran += 1))
        const difference = (base: string): KeptTarget => ({ _tag: 'Difference', snapshotId: 's2', base, changed: [], removed: [] })
        const none = yield* use('f', difference('s1'), program)
        yield* use('f', whole('s1', [a]), program)
        const other = yield* use('f', difference('s0'), program)

        assert.deepStrictEqual([none, other, ran], [Option.some('unknown'), Option.some('unknown'), 1])
      }),
    ),
  )

  it.live('a command cut short leaves nothing for the next one', () =>
    live(
      Effect.gen(function* () {
        const { fs, path, entry, use } = yield* folders()
        const a = yield* entry('a.txt', 'one')
        const inside = yield* Deferred.make<void>()
        const cut = yield* Effect.forkScoped(
          use('f', whole('s1', [a]), directory =>
            Effect.gen(function* () {
              yield* fs.writeFileString(path.join(directory, 'a.txt'), 'broken')
              yield* fs.writeFileString(path.join(directory, 'left.txt'), 'left')
              yield* Deferred.succeed(inside, undefined)
              yield* Effect.never
            }),
          ),
        )
        yield* Deferred.await(inside)
        yield* Fiber.interrupt(cut)
        const seen: Array<string> = []
        const refused = yield* use('f', { _tag: 'Difference', snapshotId: 's2', base: 's1', changed: [], removed: [] }, directory =>
          Effect.gen(function* () {
            seen.push(...(yield* fs.readDirectory(directory)), yield* fs.readFileString(path.join(directory, 'a.txt')))
          }),
        )

        assert.deepStrictEqual([refused, seen], [Option.none(), ['a.txt', 'one']])
      }),
    ),
  )

  it.live('an update cut short halfway is finished before the next command, stale installs included', () =>
    live(
      Effect.gen(function* () {
        const halfway = yield* Deferred.make<void>()
        let stopAt = ''
        const { fs, path, entry, use } = yield* folders({
          beforeCopy: blob => (blob === stopAt ? Effect.andThen(Deferred.succeed(halfway, undefined), Effect.never) : Effect.void),
        })
        const old = [yield* entry('a.txt', 'old a'), yield* entry('b.txt', 'old b'), yield* entry('gone.txt', 'gone'), yield* entry('pnpm-lock.yaml', 'v1')]
        yield* use('f', whole('s1', old), directory =>
          Effect.andThen(fs.makeDirectory(path.join(directory, 'node_modules')), fs.writeFileString(path.join(directory, 'node_modules', 'x'), 'old')),
        )
        const changed = [yield* entry('a.txt', 'new a'), yield* entry('b.txt', 'new b'), yield* entry('pnpm-lock.yaml', 'v2')]
        stopAt = changed[1]?.hash ?? ''
        let ran = false
        const cut = yield* Effect.forkScoped(
          use('f', { _tag: 'Difference', snapshotId: 's2', base: 's1', changed, removed: ['gone.txt'] }, () => Effect.sync(() => (ran = true))),
        )
        yield* Deferred.await(halfway)
        yield* Fiber.interrupt(cut)
        stopAt = ''
        const seen: Array<string> = []
        const refused = yield* use('f', { _tag: 'Difference', snapshotId: 's3', base: 's2', changed: [], removed: [] }, directory =>
          Effect.gen(function* () {
            seen.push(...(yield* fs.readDirectory(directory)).sort())
            for (const file of ['a.txt', 'b.txt', 'pnpm-lock.yaml']) seen.push(yield* fs.readFileString(path.join(directory, file)))
          }),
        )

        assert.deepStrictEqual([ran, refused, seen], [false, Option.none(), ['a.txt', 'b.txt', 'pnpm-lock.yaml', 'new a', 'new b', 'v2']])
      }),
    ),
  )

  it.live('the first fill creates each directory once and removes nothing', () =>
    live(
      Effect.gen(function* () {
        const { fs, path, entry, use, calls } = yield* folders()
        const files = yield* Effect.forEach(
          Array.from({ length: 30 }, (_, index) => index),
          index => entry(`src/part-${index % 3}/file-${index}.txt`, `text ${index}`),
        )
        const before = { ...calls }
        const filled = { makeDirectory: 0, remove: 0 }
        const seen: Array<string> = []
        yield* use('f', whole('s1', files), directory =>
          Effect.gen(function* () {
            filled.makeDirectory = calls.makeDirectory - before.makeDirectory
            filled.remove = calls.remove - before.remove
            for (const file of files) seen.push(yield* fs.readFileString(path.join(directory, file.path)))
          }),
        )

        assert.deepStrictEqual(
          seen,
          files.map((_, index) => `text ${index}`),
        )
        // The folder itself, `src` and its three parts.
        assert.deepStrictEqual(filled, { makeDirectory: 5, remove: 0 })
      }),
    ),
  )

  it.live('a first fill cut short halfway is replaced by what the next command needs', () =>
    live(
      Effect.gen(function* () {
        const halfway = yield* Deferred.make<void>()
        let stopAt = ''
        const { fs, path, entry, use } = yield* folders({
          beforeCopy: blob => (blob === stopAt ? Effect.andThen(Deferred.succeed(halfway, undefined), Effect.never) : Effect.void),
        })
        const first = [yield* entry('old/a.txt', 'old a'), yield* entry('same.txt', 'old same'), yield* entry('z.txt', 'z')]
        stopAt = first[2]?.hash ?? ''
        const cut = yield* Effect.forkScoped(use('f', whole('s1', first), () => Effect.void))
        yield* Deferred.await(halfway)
        yield* Fiber.interrupt(cut)
        stopAt = ''
        const next = [yield* entry('same.txt', 'new same'), yield* entry('new/b.txt', 'b')]
        const seen: Array<string> = []
        yield* use('f', whole('s2', next), directory =>
          Effect.gen(function* () {
            seen.push(...(yield* fs.readDirectory(directory)).sort())
            for (const file of next) seen.push(yield* fs.readFileString(path.join(directory, file.path)))
          }),
        )

        assert.deepStrictEqual(seen, ['new', 'same.txt', 'new same', 'b'])
      }),
    ),
  )

  it.live('a manifest directory outside the folder is refused and not created', () =>
    live(
      Effect.gen(function* () {
        const { fs, path, homeDirectory, entry, use } = yield* folders()
        const outside = yield* entry('../../outside/a.txt', 'one')
        let ran = false
        const refused = yield* use('f', whole('s1', [outside]), () => Effect.sync(() => (ran = true)))

        assert.deepStrictEqual([refused, ran, yield* fs.exists(path.join(homeDirectory, 'outside'))], [Option.some('unavailable'), false, false])
      }),
    ),
  )

  it.live('an edit that keeps the size and the modification time is found and undone', () =>
    live(
      Effect.gen(function* () {
        const { fs, path, entry, use } = yield* folders()
        const a = yield* entry('a.txt', 'one')
        yield* use('f', whole('s1', [a]), directory =>
          Effect.gen(function* () {
            const file = path.join(directory, 'a.txt')
            yield* fs.utimes(file, 1_700_000_000, 1_700_000_000)
            yield* fs.writeFileString(file, 'two')
            yield* fs.utimes(file, 1_700_000_000, 1_700_000_000)
          }),
        )
        const seen: Array<string> = []
        yield* use('f', whole('s1', [a]), directory => Effect.map(fs.readFileString(path.join(directory, 'a.txt')), text => seen.push(text)))

        assert.deepStrictEqual(seen, ['one'])
      }),
    ),
  )

  it.live('only the newest folders stay, and a worker that starts again clears what the last one left', () =>
    live(
      Effect.gen(function* () {
        const { fs, path, homeDirectory, blobDirectory, entry, use } = yield* folders({ maxFolders: 2 })
        const a = yield* entry('a.txt', 'one')
        for (const id of ['f1', 'f2', 'f3']) yield* use(id, whole('s1', [a]), () => Effect.void)
        const left = fs.readDirectory(path.join(homeDirectory, 'kept')).pipe(Effect.orElseSucceed((): Array<string> => []))
        assert.deepStrictEqual((yield* left).map(name => name.slice(0, 2)).sort(), ['f2', 'f3'])

        yield* KeptFolders.make({ homeDirectory, blobDirectory })
        assert.deepStrictEqual(yield* left, [])
      }),
    ),
  )
})
