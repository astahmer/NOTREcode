import * as NodeServices from '@effect/platform-node/NodeServices'
import { assert, describe, it } from '@effect/vitest'
import { Effect, FileSystem, Path, Stream } from 'effect'
import { ChildProcess, ChildProcessSpawner } from 'effect/process'
import { ForkSync } from '../src/fork-sync.ts'

/**
 * Owner round 26 (item 5): a notrecode fork against real git and jj. Upstream gains a release, a security fix and a feature
 * after the fork was made; the fork has work of its own. The checkout reads as a fork, compares nothing until upstream
 * is fetched, previews the sync with its conflicts, and syncs (a merge for git, a rebase for jj) only when nothing
 * conflicts.
 */

const identity = ['-c', 'user.name=Ada', '-c', 'user.email=ada@example.invalid', '-c', 'commit.gpgsign=false', '-c', 'tag.gpgsign=false']

const decoder = new TextDecoder()

const exec = (command: string, cwd: string, args: ReadonlyArray<string>) =>
  Effect.scoped(
    Effect.gen(function* () {
      const spawner = yield* ChildProcessSpawner.ChildProcessSpawner
      const handle = yield* spawner.spawn(
        ChildProcess.make(command, args, {
          cwd,
          env: { JJ_USER: 'Ada', JJ_EMAIL: 'ada@example.invalid', JJ_CONFIG: '/dev/null' },
          extendEnv: true,
          stdin: 'ignore',
        }),
      )
      const text = (stream: typeof handle.stdout) =>
        Stream.runFold(
          stream,
          () => '',
          (all, chunk) => all + decoder.decode(chunk),
        )
      const [code, out, err] = yield* Effect.all([handle.exitCode, text(handle.stdout), text(handle.stderr)], { concurrency: 'unbounded' })
      if (Number(code) !== 0) return yield* Effect.die(new Error(`${command} ${args.join(' ')}: ${err}`))

      return out.trim()
    }),
  )

const git = (cwd: string, ...args: ReadonlyArray<string>) => exec('git', cwd, [...identity, ...args])

const write = (repository: string, file: string, text: string) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem
    const path = yield* Path.Path
    yield* fs.writeFileString(path.join(repository, file), `${text}\n`)
  })

const commit = (repository: string, file: string, message: string, text = message) =>
  Effect.gen(function* () {
    yield* write(repository, file, text)
    yield* git(repository, 'add', '.')
    yield* git(repository, 'commit', '--quiet', '-m', message)
  })

/** Upstream, the person's fork of it (a bare copy, their origin) and their checkout, then upstream moves on. */
const fixture = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem
  const path = yield* Path.Path
  const root = yield* fs.makeTempDirectoryScoped({ prefix: 'notrecode-fork-' })
  const upstream = path.join(root, 'upstream')
  const fork = path.join(root, 'fork.git')
  const checkout = path.join(root, 'checkout')
  yield* fs.makeDirectory(upstream)
  yield* git(upstream, 'init', '--quiet', '--initial-branch=main')
  yield* commit(upstream, 'README.md', 'chore: first revision')
  yield* git(root, 'clone', '--quiet', '--bare', upstream, fork)
  yield* git(root, 'clone', '--quiet', fork, checkout)
  // The plugin's own merge runs git in the checkout without the test helper's -c identity flags: the scratch HOME has no
  // global git config, so the checkout carries the identity a person's machine would.
  yield* git(checkout, 'config', 'user.name', 'Ada')
  yield* git(checkout, 'config', 'user.email', 'ada@example.invalid')
  yield* git(checkout, 'config', 'commit.gpgsign', 'false')

  const moveOn = Effect.gen(function* () {
    yield* commit(upstream, 'tabs.ts', 'feat(web): tab hovercards')
    yield* commit(upstream, 'paths.ts', 'fix(security): escape served paths')
    yield* git(upstream, 'tag', 'v0.2.0')
    yield* commit(upstream, 'notes.md', 'docs: release notes')
  })
  return { root, upstream, fork, checkout, moveOn }
})

const options = (checkout: string | null, upstreamUrl: string) => ({
  checkout,
  upstreamRemote: 'upstream',
  upstreamUrl,
  branch: 'main',
  suggestOnRelease: true,
  suggestOnSecurity: true,
  suggestAfterChanges: 10,
})

describe('fork-sync against real git', () => {
  it.effect(
    'reads a fork, fetches upstream, shows its changelog and why to sync, previews, then merges it in',
    () =>
      Effect.gen(function* () {
        const { upstream, checkout, moveOn } = yield* fixture
        yield* moveOn
        yield* commit(checkout, 'mine.ts', 'feat: my own panel')
        const sync = yield* ForkSync.make(options(checkout, upstream))

        const before = yield* sync.status()
        assert.strictEqual(before.kind, 'fork')
        assert.strictEqual(before.checkout?.vcs, 'git')
        assert.isFalse(before.upstream.present)
        assert.isFalse(before.fetched)
        assert.include(before.next ?? '', 'notre fork fetch')

        const fetched = yield* sync.fetch()
        assert.isTrue(fetched.upstream.present)
        assert.isTrue(fetched.fetched)
        assert.strictEqual(fetched.behind, 3)
        assert.strictEqual(fetched.ahead, 1)
        assert.deepStrictEqual(fetched.releases, ['v0.2.0'])
        assert.deepStrictEqual(
          fetched.changes.map(change => [change.kind, change.subject]),
          [
            ['other', 'docs: release notes'],
            ['security', 'fix(security): escape served paths'],
            ['feat', 'feat(web): tab hovercards'],
          ],
        )
        assert.strictEqual(fetched.userVisible, 2)
        assert.isTrue(fetched.due)
        assert.deepStrictEqual(
          fetched.reasons.map(reason => reason.kind),
          ['security', 'release'],
        )

        const preview = yield* sync.preview()
        assert.strictEqual(preview.method, 'merge')
        assert.deepStrictEqual(preview.conflicts, [])
        assert.isNull(preview.blocked)
        assert.strictEqual(preview.files, 3)
        assert.include(preview.plan.join('\n'), 'git merge')

        const done = yield* sync.sync()
        assert.strictEqual(done.method, 'merge')
        assert.strictEqual(done.count, 3)
        assert.strictEqual(done.status.behind, 0)
        assert.strictEqual(done.status.ahead, 2, 'its own revision and the merge')
        assert.isFalse(done.status.due)
        assert.include(done.next.join('\n'), 'notre serve')
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
    30_000,
  )

  it.effect(
    'reports the files that would conflict and refuses to sync over them, leaving the checkout as it was',
    () =>
      Effect.gen(function* () {
        const { upstream, checkout } = yield* fixture
        yield* commit(upstream, 'README.md', 'feat: upstream readme', 'upstream words')
        yield* commit(checkout, 'README.md', 'feat: fork readme', 'fork words')
        const sync = yield* ForkSync.make(options(checkout, upstream))
        yield* sync.fetch()
        const preview = yield* sync.preview()
        assert.deepStrictEqual(preview.conflicts, ['README.md'])
        assert.include(preview.blocked ?? '', 'README.md')
        const head = yield* git(checkout, 'rev-parse', 'HEAD')
        const refused = yield* Effect.flip(sync.sync())
        assert.include(refused.message, 'README.md')
        assert.include(refused.hint, 'git merge upstream/main')
        assert.strictEqual(yield* git(checkout, 'rev-parse', 'HEAD'), head)
        assert.strictEqual(yield* git(checkout, 'status', '--porcelain'), '')
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
    30_000,
  )

  it.effect(
    'fast-forwards a clone of upstream, refuses uncommitted edits, and is off where notrecode runs from no checkout',
    () =>
      Effect.gen(function* () {
        const { root, upstream, moveOn } = yield* fixture
        const path = yield* Path.Path
        const clone = path.join(root, 'clone')
        yield* git(root, 'clone', '--quiet', upstream, clone)
        yield* moveOn
        const sync = yield* ForkSync.make(options(clone, upstream))
        const fetched = yield* sync.fetch()
        assert.strictEqual(fetched.kind, 'clone')
        assert.strictEqual(fetched.upstream.remote, 'origin')
        assert.strictEqual(fetched.behind, 3)

        yield* write(clone, 'README.md', 'a local edit')
        const dirty = yield* sync.preview()
        assert.include(dirty.blocked ?? '', 'uncommitted edits')
        yield* git(clone, 'checkout', '--quiet', '--', 'README.md')
        const preview = yield* sync.preview()
        assert.strictEqual(preview.method, 'fast-forward')
        const done = yield* sync.sync()
        assert.strictEqual(done.status.behind, 0)
        assert.strictEqual(yield* git(clone, 'rev-parse', 'HEAD'), yield* git(clone, 'rev-parse', 'origin/main'))

        const none = yield* (yield* ForkSync.make(options(null, upstream))).status()
        assert.strictEqual(none.kind, 'none')
        assert.isNull(none.checkout)
        assert.include(none.next ?? '', 'fork-sync.checkout')
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
    30_000,
  )
})

describe('fork-sync against real jj', () => {
  it.effect(
    'reads the status without writing an operation, also after an edit jj has not recorded',
    () =>
      Effect.gen(function* () {
        const { root, upstream, fork } = yield* fixture
        const path = yield* Path.Path
        const checkout = path.join(root, 'jj')
        yield* exec('jj', root, ['git', 'clone', '--quiet', fork, checkout])
        const operation = exec('jj', checkout, ['op', 'log', '--ignore-working-copy', '--no-graph', '-n', '1', '-T', 'id'])
        const before = yield* operation
        yield* write(checkout, 'mine.ts', 'an edit jj has not recorded')
        const sync = yield* ForkSync.make(options(checkout, upstream))
        const status = yield* sync.status()
        assert.strictEqual(status.checkout?.vcs, 'jj')
        assert.strictEqual(yield* operation, before)
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
    30_000,
  )

  it.effect(
    'rebases the working copy of a jj fork onto upstream',
    () =>
      Effect.gen(function* () {
        const { root, upstream, fork, moveOn } = yield* fixture
        const path = yield* Path.Path
        const checkout = path.join(root, 'jj')
        yield* exec('jj', root, ['git', 'clone', '--quiet', fork, checkout])
        yield* write(checkout, 'mine.ts', 'my own panel')
        yield* exec('jj', checkout, ['commit', '--quiet', '-m', 'feat: my own panel'])
        yield* moveOn
        const sync = yield* ForkSync.make(options(checkout, upstream))
        const fetched = yield* sync.fetch()
        assert.strictEqual(fetched.checkout?.vcs, 'jj')
        assert.strictEqual(fetched.kind, 'fork')
        assert.strictEqual(fetched.behind, 3)
        assert.strictEqual(fetched.ahead, 1, 'the empty working copy does not count')
        const preview = yield* sync.preview()
        assert.strictEqual(preview.method, 'rebase')
        assert.include(preview.plan.join('\n'), 'jj rebase -b @ -d main@upstream')
        const done = yield* sync.sync()
        assert.strictEqual(done.method, 'rebase')
        assert.strictEqual(done.status.behind, 0)
        assert.strictEqual(done.status.ahead, 1)
        assert.strictEqual(
          yield* exec('jj', checkout, ['log', '--no-graph', '--ignore-working-copy', '-r', '@--', '-T', 'description.first_line()']),
          'docs: release notes',
        )
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
    30_000,
  )
})
