import * as NodeServices from '@effect/platform-node/NodeServices'
import { assert, describe, it } from '@effect/vitest'
import { Kernel } from '@notrecode/kernel/kernel-service'
import { pluginsHistory, pluginsRevert } from '@notrecode/plugin-host/contracts'
import { WallClock } from '@notrecode/runtime-contracts/wall-clock'
import { Effect, FileSystem, Path } from 'effect'
import { ChildProcessSpawner } from 'effect/process'
import { pluginsInstall, pluginsSync, pluginsUpdate } from '../src/contracts.ts'
import { Sources } from '../src/sources.ts'
import { scratch, session, writeGreeter } from './harness.ts'

/** T19 (plans/work/themes-v2.md): the lock pins the commit and the bytes, a moved tag is refused, a revert restores the lock. */

const git = (cwd: string, ...args: ReadonlyArray<string>) =>
  Sources.runCommand({
    command: 'git',
    args: ['-c', 'user.name=notrecode', '-c', 'user.email=notrecode@example.invalid', '-c', 'commit.gpgsign=false', ...args],
    cwd,
    hint: 'git is required for this test',
  })

const invoke = <A, E>(use: (kernel: typeof Kernel.Service) => Effect.Effect<A, E>) => Effect.flatMap(Effect.service(Kernel), use)
const greet = invoke(kernel => kernel.invokeEncoded('greet.say', { name: 'ada' }))

/** A tiny git repository under the ignored `.tmp/t19-impl/<day>/`, removed with the test. */
const repository = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem
  const path = yield* Path.Path
  const root = path.join(import.meta.dirname, '..', '..', '..', '.tmp', 't19-impl', '2026-12-20', WallClock.randomFloat().toString(36).slice(2))
  yield* Effect.addFinalizer(() => Effect.ignore(fs.remove(root, { recursive: true })))
  yield* writeGreeter({ directory: root })
  yield* git(root, 'init', '--quiet', '--initial-branch=main')
  yield* git(root, 'add', '.')
  yield* git(root, 'commit', '--quiet', '-m', 'v1')

  return { root, head: git(root, 'rev-parse', 'HEAD') }
})

const publishV2 = (root: string) =>
  Effect.gen(function* () {
    yield* writeGreeter({ directory: root, version: '2.0.0', greeting: 'hi' })
    yield* git(root, 'commit', '--quiet', '-am', 'v2')

    return yield* git(root, 'rev-parse', 'HEAD')
  })

const install = (source: string) => invoke(kernel => kernel.invoke(pluginsInstall, { source, grant: ['trusted'] }))
const lockOf = (home: string) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem
    const path = yield* Path.Path

    return JSON.parse(yield* fs.readFileString(path.join(home, 'plugins.lock.json'))).plugins.greeter
  })

describe('plugin lock pins the commit and the bytes (T19)', () => {
  it.live(
    'keeps v1 when v2 appears, then restores v1 after an explicit v2 install',
    () =>
      Effect.gen(function* () {
        const { home } = yield* scratch
        const repo = yield* repository
        const first = yield* repo.head
        yield* git(repo.root, 'tag', 'v1')
        yield* session({ home, use: install(`git+${repo.root}#v1`) })
        const pinned = yield* lockOf(home)
        assert.deepStrictEqual(pinned.resolved, { commit: first })
        assert.match(pinned.integrity, /^sha256-[0-9a-f]{64}$/)

        const second = yield* publishV2(repo.root)
        yield* git(repo.root, 'tag', 'v2')
        yield* session({
          home,
          use: Effect.gen(function* () {
            yield* invoke(kernel => kernel.invoke(pluginsUpdate, { id: 'greeter' }))
            const unchanged = yield* lockOf(home)
            assert.deepStrictEqual(unchanged.resolved, { commit: first })
            assert.strictEqual(unchanged.integrity, pinned.integrity)
            assert.strictEqual(yield* greet, 'hello ada')

            yield* install(`git+${repo.root}#v2`)
            const replacement = yield* lockOf(home)
            assert.deepStrictEqual(replacement.resolved, { commit: second })
            assert.match(replacement.integrity, /^sha256-[0-9a-f]{64}$/)
            assert.notStrictEqual(replacement.integrity, pinned.integrity)
            assert.strictEqual(yield* greet, 'hi ada')

            const history = yield* invoke(kernel => kernel.invoke(pluginsHistory, {}))
            const older = history.filter(entry => entry.status === 'good' && Object.keys(entry.files).length > 0).at(-1)
            assert.isDefined(older)
            yield* invoke(kernel => kernel.invoke(pluginsRevert, { to: older?.id ?? -1, restoreFiles: true }))
            const restored = yield* lockOf(home)
            assert.deepStrictEqual(restored.resolved, { commit: first })
            assert.strictEqual(restored.integrity, pinned.integrity)
            assert.deepStrictEqual(restored.source, pinned.source)
            assert.strictEqual(yield* greet, 'hello ada')
          }),
        })
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
    // Two local git releases and a plugin host reload for each replacement.
    60_000,
  )

  it.live(
    'refuses an update whose tag moved to another commit, and takes it with acceptMovedTag',
    () =>
      Effect.gen(function* () {
        const dirs = yield* scratch
        const repo = yield* repository
        const first = yield* repo.head
        yield* git(repo.root, 'tag', 'v1')
        yield* session({ home: dirs.home, use: install(`git+${repo.root}#v1`) })
        const second = yield* publishV2(repo.root)
        yield* git(repo.root, 'tag', '-f', 'v1')

        yield* session({
          home: dirs.home,
          use: Effect.gen(function* () {
            const refused = yield* Effect.flip(invoke(kernel => kernel.invoke(pluginsUpdate, { id: 'greeter' })))
            assert.include(refused.message, `${first} -> ${second}`)
            assert.include(refused.hint, 'notre plugins update greeter --accept-moved-tag')
            assert.strictEqual(yield* greet, 'hello ada', 'the refused update changed nothing')
          }),
        })
        assert.deepStrictEqual((yield* lockOf(dirs.home)).resolved, { commit: first })

        yield* session({
          home: dirs.home,
          use: Effect.gen(function* () {
            const updated = yield* invoke(kernel => kernel.invoke(pluginsUpdate, { id: 'greeter', acceptMovedTag: true }))
            assert.deepStrictEqual(
              updated.map(each => [each.id, each.changed]),
              [['greeter', true]],
            )
          }),
        })
        assert.deepStrictEqual((yield* lockOf(dirs.home)).resolved, { commit: second })
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
    60_000,
  )

  it.live(
    'does not load a plugin whose content differs from its lock integrity, and sync offers the locked copy without replacing it',
    () =>
      Effect.gen(function* () {
        const dirs = yield* scratch
        const fs = yield* FileSystem.FileSystem
        const path = yield* Path.Path
        const source = path.join(dirs.sources, 'greeter')
        yield* writeGreeter({ directory: source })
        const lock = yield* session({ home: dirs.home, use: Effect.map(install(source), result => result.lock) })
        // A second copy of the installation: a plugin module Node already imported at one path would answer from its cache, never from the tampered files.
        const home = path.join(dirs.root, 'home-tampered')
        yield* fs.copy(dirs.home, home)
        const content = path.join(home, 'plugins', 'greeter', 'content', lock.integrity.slice('sha256-'.length, 'sha256-'.length + 16))
        const entryFile = path.join(content, lock.entry)
        yield* fs.writeFileString(entryFile, `${yield* fs.readFileString(entryFile)}\n// tampered\n`)

        yield* session({
          home,
          use: Effect.gen(function* () {
            const refused = yield* Effect.flip(greet)
            assert.include(String(refused), 'greet.say')
            const history = yield* invoke(kernel => kernel.invoke(pluginsHistory, {}))
            assert.isTrue(history.some(entry => entry.status === 'rejected' && (entry.reason ?? '').includes('notre plugins sync')))
          }),
        })

        yield* session({
          home,
          use: Effect.gen(function* () {
            const synced = yield* invoke(kernel => kernel.invoke(pluginsSync, {}))
            const offer = synced[0]?.kept?.[0]
            assert.isDefined(offer)
            assert.include(yield* fs.readFileString(entryFile), '// tampered')
            assert.strictEqual(yield* fs.readFileString(path.join(offer.file, lock.entry)), yield* fs.readFileString(path.join(source, lock.entry)))
          }),
        })
        yield* session({ home, use: Effect.map(Effect.flip(greet), error => assert.include(String(error), 'greet.say')) })
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
    60_000,
  )

  it.live(
    'a revert writes the lock entry of the version it serves again',
    () =>
      Effect.gen(function* () {
        const dirs = yield* scratch
        const repo = yield* repository
        const first = yield* repo.head
        const spawner = yield* ChildProcessSpawner.ChildProcessSpawner
        yield* session({
          home: dirs.home,
          use: Effect.gen(function* () {
            yield* install(`git+${repo.root}#main`)
            const before = yield* lockOf(dirs.home)
            assert.strictEqual(before.resolved.commit, first)
            const second = yield* Effect.provideService(publishV2(repo.root), ChildProcessSpawner.ChildProcessSpawner, spawner)
            yield* invoke(kernel => kernel.invoke(pluginsUpdate, { id: 'greeter' }))
            assert.strictEqual((yield* lockOf(dirs.home)).resolved.commit, second)

            const history = yield* invoke(kernel => kernel.invoke(pluginsHistory, {}))
            const older = history.filter(entry => entry.status === 'good' && Object.keys(entry.files).length > 0).at(-1)
            assert.isDefined(older)
            yield* invoke(kernel => kernel.invoke(pluginsRevert, { to: older?.id ?? -1, restoreFiles: true }))
            assert.strictEqual(yield* greet, 'hello ada')

            const after = yield* lockOf(dirs.home)
            assert.deepStrictEqual(after.resolved, { commit: first })
            assert.strictEqual(after.integrity, before.integrity)
            assert.strictEqual(after.version, '1.0.0')
          }),
        })
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
    60_000,
  )
})
