import { makeWhatsNew } from '../src/whats-new.ts'
import * as NodeServices from '@effect/platform-node/NodeServices'
import { assert, describe, it } from '@effect/vitest'
import { Effect, FileSystem, Option, Path, Queue, Ref, Schedule, Stream } from 'effect'
import { ChildProcess, ChildProcessSpawner } from 'effect/process'
import { CheckoutUpdate } from '../src/checkout-update.ts'
import { Sources } from '../src/sources.ts'
import { LandPolicy } from '../src/auto-restart.ts'

/**
 * Update NOTREcode against real git (owner round 9): an "origin" repository that gains revisions and the checkout cloned
 * from it, as the live server's. The checkout reads what it is behind without fetching, fetches on request, and
 * fast-forwards only when it can do so without touching local work.
 */

const git = (cwd: string, ...args: ReadonlyArray<string>) =>
  Sources.runCommand({
    command: 'git',
    args: ['-c', 'user.name=Ada', '-c', 'user.email=ada@example.invalid', '-c', 'commit.gpgsign=false', ...args],
    cwd,
    hint: 'git is required for this test',
  })

const commit = (repository: string, file: string, message: string) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem
    const path = yield* Path.Path
    yield* fs.writeFileString(path.join(repository, file), `${message}\n`)
    yield* git(repository, 'add', '.')
    yield* git(repository, 'commit', '--quiet', '-m', message)
  })

/** An origin with one revision and a checkout of it, plus `later` revisions origin gains after the clone. */
const fixture = (later: ReadonlyArray<string>) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem
    const path = yield* Path.Path
    const root = yield* fs.makeTempDirectoryScoped({ prefix: 'notrecode-update-' })
    const origin = path.join(root, 'origin')
    const checkout = path.join(root, 'checkout')
    yield* fs.makeDirectory(origin)
    yield* git(origin, 'init', '--quiet', '--initial-branch=main')
    yield* commit(origin, 'README.md', 'chore: first revision')
    yield* git(root, 'clone', '--quiet', origin, checkout)
    for (const [index, message] of later.entries()) yield* commit(origin, `file-${index}.txt`, message)

    return { origin, checkout }
  })

const jj = (cwd: string, ...args: ReadonlyArray<string>) =>
  Sources.runCommand({
    command: 'jj',
    args: ['--config', 'user.name=Ada', '--config', 'user.email=ada@example.invalid', ...args],
    cwd,
    hint: 'jj is required for this test',
  })

const make = (checkout: string | null) => CheckoutUpdate.make({ checkout, remote: 'origin', branch: 'main' })

const texts = (report: { readonly changes: ReadonlyArray<{ readonly text: string }> }) => report.changes.map(change => change.text)

describe('Update notrecode: the checkout it runs from', () => {
  it.effect('installed notes stop at the running build and only Mark all moves their cursor', () =>
    Effect.gen(function* () {
      const { checkout } = yield* fixture([])
      const home = yield* (yield* FileSystem.FileSystem).makeTempDirectoryScoped()
      const open = (directory: string | null) =>
        Effect.gen(function* () {
          const update = yield* make(directory)
          const news = yield* makeWhatsNew({ home, plugins: () => Effect.succeed([]), history: update.history })
          yield* news.baseline()

          return news
        })
      yield* commit(checkout, 'old', 'feat: old\n\nChangelog: Already installed.')
      const first = yield* open(checkout)
      assert.deepStrictEqual((yield* first.read({})).changes, [])
      yield* commit(checkout, 'a', 'feat: first\n\nChangelog: One.\nChangelog: Two.')
      yield* commit(checkout, 'b', 'fix: hidden\n\nChangelog: none')
      yield* commit(checkout, 'c', 'feat: last\n\nChangelog: Latest.')
      const next = yield* open(checkout)
      const report = yield* next.read({})
      assert.deepStrictEqual(texts(report), ['Latest.', 'One.', 'Two.'])
      yield* commit(checkout, 'd', 'feat: future\n\nChangelog: Future.')
      assert.deepStrictEqual(texts(yield* next.ack({ through: '1.0.0' })), texts(report))
      assert.deepStrictEqual(texts(yield* next.ack({ through: 'all', build: report.build ?? '' })), [])
      const restarted = yield* open(checkout)
      assert.deepStrictEqual(texts(yield* restarted.read({})), ['Future.'])
      assert.isTrue(yield* Effect.isFailure(restarted.ack({ through: 'all', build: report.build ?? '' })))
      assert.deepStrictEqual(texts(yield* restarted.read({})), ['Future.'])
      const missing = yield* open(null)
      assert.include((yield* missing.read({})).historyHint, 'history')
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  )
  it.effect('lines seen one by one leave the unread list and stay in the full one; the last of them moves the cursor', () =>
    Effect.gen(function* () {
      const { checkout } = yield* fixture([])
      const fs = yield* FileSystem.FileSystem
      const home = yield* fs.makeTempDirectoryScoped()
      const news = Effect.gen(function* () {
        const update = yield* make(checkout)

        return yield* makeWhatsNew({ home, plugins: () => Effect.succeed([]), history: update.history })
      })
      yield* (yield* news).baseline()
      yield* commit(checkout, 'a', 'feat(threads): first\n\nChangelog: One.\nChangelog: Two.')
      yield* commit(checkout, 'b', 'feat(ai-accounts): last\n\nChangelog: three')
      const running = yield* news
      const [last, one, two] = (yield* running.read({})).changes
      assert.deepStrictEqual([last?.text, last?.area, one?.area], ['Three.', 'AI accounts', 'Threads'])
      assert.deepStrictEqual(texts(yield* running.ack({ seen: [last?.id ?? ''] })), ['One.', 'Two.'])
      assert.deepStrictEqual(
        (yield* running.read({ seen: true })).changes.map(change => [change.text, change.unread]),
        [
          ['Three.', false],
          ['One.', true],
          ['Two.', true],
        ],
      )
      assert.deepStrictEqual(texts(yield* running.ack({ seen: [one?.id ?? '', two?.id ?? ''] })), [])
      assert.notInclude(yield* fs.readFileString(`${home}/whats-new.json`), last?.id ?? '')
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  )
  it.effect('unread changes come from the revisions above the last read build, and the full list goes on below it', () =>
    Effect.gen(function* () {
      const { checkout } = yield* fixture([])
      const head = git(checkout, 'rev-parse', 'HEAD').pipe(Effect.map(output => output.trim()))
      yield* commit(checkout, 'a', 'feat(runs): one\n\nChangelog: One goes on\nover a second line.')
      const cursor = yield* head
      yield* git(checkout, 'checkout', '--quiet', '-b', 'side')
      yield* commit(checkout, 'side', 'feat: side\n\nChangelog: Side.')
      const side = yield* head
      yield* git(checkout, 'checkout', '--quiet', 'main')
      yield* commit(checkout, 'b', 'feat(runs): two\n\nChangelog: Two.')
      const { history } = yield* make(checkout)
      const build = yield* head
      const read = (from: string | undefined, seen: boolean) =>
        Effect.map(history({ cursor: from, seen }), found => [found.build, found.changes.map(change => [change.text, change.unread])])
      assert.deepStrictEqual(yield* read(cursor, false), [build, [['Two.', true]]])
      const both = [
        ['Two.', true],
        ['One goes on over a second line.', false],
      ]
      assert.deepStrictEqual(yield* read(cursor, true), [build, both])
      assert.deepStrictEqual(yield* read(build, false), [build, []])
      assert.deepStrictEqual(yield* read(undefined, false), [build, []])
      // Another branch's build says nothing about what is new here.
      assert.deepStrictEqual(yield* read(side, false), [null, []])
      assert.deepStrictEqual(yield* read(side, true), [null, []])
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  )
  it.effect(
    'reads nothing new until fetched, lists the fetched revisions newest first, then fast-forwards onto them',
    () =>
      Effect.gen(function* () {
        const { checkout } = yield* fixture(['feat: one\n\nChangelog: One is here.', 'fix: two\n\nChangelog: none', 'docs: three'])
        const update = yield* make(checkout)

        // Reading never fetches: the clone's view of origin is still the first revision.
        const before = yield* update.status()
        assert.strictEqual(before.behind, 0)
        assert.isFalse(before.canApply)
        assert.strictEqual(before.checkout?.vcs, 'git')

        const fetched = yield* update.fetch()
        assert.strictEqual(fetched.behind, 3)
        assert.strictEqual(fetched.ahead, 0)
        assert.deepStrictEqual(
          fetched.incoming.map(revision => [revision.subject, revision.author]),
          [
            ['docs: three', 'Ada'],
            ['fix: two', 'Ada'],
            ['feat: one', 'Ada'],
          ],
        )
        // What's new reads each revision's `Changelog:` trailer as written; a revision with none has no field.
        assert.deepStrictEqual(
          fetched.incoming.map(revision => revision.changelog),
          [undefined, 'none', 'One is here.'],
        )
        // Every row carries its commit time (`%ct`, epoch ms), newest first: the panel and the CLI print that date.
        const commitTimes = yield* Effect.forEach(fetched.incoming, revision =>
          Effect.map(git(checkout, 'log', '-1', '--format=%ct', revision.commit), seconds => Number(seconds) * 1000),
        )
        assert.deepStrictEqual(
          fetched.incoming.map(revision => revision.at),
          commitTimes,
        )
        assert.deepStrictEqual(
          fetched.incoming.map(revision => revision.at),
          fetched.incoming.map(revision => revision.at).sort((left, right) => right - left),
        )
        assert.strictEqual(fetched.files, 3)
        assert.isFalse(fetched.installs)
        assert.isTrue(fetched.canApply)
        assert.isNull(fetched.blocked)
        assert.isNotNull(fetched.fetchedAt)
        assert.include(fetched.commands.join('\n'), 'git merge --ff-only origin/main')
        // The checkout's head carries its commit time, so the panel says how old it is.
        const headAt = Number(yield* git(checkout, 'log', '-1', '--format=%ct', 'HEAD')) * 1000
        assert.strictEqual(fetched.checkout?.headAt, headAt)

        const applied = yield* update.apply()
        assert.strictEqual(applied.count, 3)
        assert.notStrictEqual(applied.from, applied.to)
        assert.strictEqual(applied.status.behind, 0)
        assert.include(applied.next.join('\n'), 'notre serve')
        assert.strictEqual(yield* git(checkout, 'rev-parse', 'HEAD'), yield* git(checkout, 'rev-parse', 'origin/main'))
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
    30_000,
  )

  // Owner 2026-12-17: `notre installation update --yes` answered "already at origin/main" over new lands it had not fetched.
  it.effect(
    'an update fetches before it decides, so lands nobody fetched yet still apply',
    () =>
      Effect.gen(function* () {
        const { checkout } = yield* fixture(['feat: landed while nobody looked'])
        const update = yield* make(checkout)
        assert.strictEqual((yield* update.status()).behind, 0)
        const applied = yield* update.apply()
        assert.strictEqual(applied.count, 1)
        assert.strictEqual(yield* git(checkout, 'rev-parse', 'HEAD'), yield* git(checkout, 'rev-parse', 'origin/main'))
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
    30_000,
  )

  it.effect(
    'refuses to update over uncommitted edits or a diverged history, and says how to update by hand',
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem
        const path = yield* Path.Path
        const { checkout } = yield* fixture(['feat: upstream'])
        const update = yield* make(checkout)
        yield* fs.writeFileString(path.join(checkout, 'README.md'), 'a local edit\n')
        const dirty = yield* update.fetch()
        assert.isFalse(dirty.canApply)
        assert.include(dirty.blocked ?? '', 'local changes in README.md')
        const refused = yield* Effect.flip(update.apply())
        assert.include(refused.message, 'local changes in README.md')
        assert.strictEqual(yield* fs.readFileString(path.join(checkout, 'README.md')), 'a local edit\n')

        yield* commit(checkout, 'local.txt', 'feat: local work')
        const diverged = yield* update.status()
        assert.strictEqual(diverged.ahead, 1)
        assert.strictEqual(diverged.behind, 1)
        assert.isFalse(diverged.canApply)
        assert.include(diverged.blocked ?? '', '1 revision origin/main does not')
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
    30_000,
  )

  it.effect(
    'says what updates an installation that runs from no checkout or a missing one',
    () =>
      Effect.gen(function* () {
        const none = yield* make(null)
        const status = yield* none.status()
        assert.isNull(status.checkout)
        assert.include(status.unavailable ?? '', 'notre update')
        assert.strictEqual((yield* Effect.flip(none.apply())).hint, 'Run `notre update` for this kind of install.')
        // A configured checkout that is not there names the setting that points at it.
        const gone = yield* (yield* make('/nonexistent/notrecode')).status()
        assert.include(gone.unavailable ?? '', 'notre config set plugin-manager.updates')
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
    30_000,
  )

  /**
   * Owner r70 #1: the live checkout is a jj workspace colocated with git, and Update… stayed grey with "update it by
   * hand". A clean jj working copy moves onto the fetched trunk (`jj new main@origin`), then the update installs and
   * builds, leaving only the restart; a working copy with changes is refused with the files named.
   */
  it.effect(
    'updates a clean jj checkout onto the fetched trunk, builds it, and refuses one with local changes, naming them',
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem
        const path = yield* Path.Path
        const root = yield* fs.makeTempDirectoryScoped({ prefix: 'notrecode-update-jj-' })
        const origin = path.join(root, 'origin')
        const checkout = path.join(root, 'checkout')
        yield* fs.makeDirectory(path.join(origin, 'apps', 'cli'), { recursive: true })
        yield* git(origin, 'init', '--quiet', '--initial-branch=main')
        // A checkout holds the CLI's build script; the build the update runs here leaves a git setting to prove it ran.
        yield* fs.writeFileString(path.join(origin, 'apps', 'cli', 'build.ts'), 'export {}\n')
        yield* commit(origin, 'README.md', 'chore: first revision')
        yield* jj(root, 'git', 'clone', '--colocate', origin, checkout)
        for (const message of ['feat: one', 'fix: two']) yield* commit(origin, `${message.length}.txt`, message)

        const update = yield* CheckoutUpdate.make({ checkout, remote: 'origin', branch: 'main', build: ['git', 'config', 'notrecode.built', 'yes'] })
        const fetched = yield* update.fetch()
        assert.strictEqual(fetched.checkout?.vcs, 'jj')
        // jj writes no FETCH_HEAD: the check reads its own fetch from jj's operation log, not "never fetched here".
        assert.isNotNull(fetched.fetchedAt)
        assert.strictEqual(fetched.behind, 2)
        assert.isNull(fetched.blocked)
        assert.isTrue(fetched.canApply)

        const applied = yield* update.apply()
        assert.strictEqual(applied.count, 2)
        assert.strictEqual(applied.status.behind, 0)
        assert.deepStrictEqual(applied.ran, ['git config notrecode.built yes'])
        assert.isNull(applied.problem)
        assert.deepStrictEqual(applied.next, ['notre serve   # the new build takes the port over; turns in progress finish first'])
        assert.strictEqual(yield* git(checkout, 'config', 'notrecode.built'), 'yes')
        // The working copy sits on the fetched trunk, empty: jj's own history, not a git fast-forward under it.
        assert.strictEqual(yield* jj(checkout, 'log', '--no-graph', '-r', '@-', '-T', 'commit_id'), yield* git(origin, 'rev-parse', 'HEAD'))
        assert.strictEqual(yield* jj(checkout, 'log', '--no-graph', '-r', '@', '-T', 'empty'), 'true')

        yield* commit(origin, 'later.txt', 'feat: three')
        yield* fs.writeFileString(path.join(checkout, 'local.txt'), 'a local edit\n')
        const dirty = yield* update.fetch()
        assert.strictEqual(dirty.behind, 1)
        assert.isFalse(dirty.canApply)
        assert.include(dirty.blocked ?? '', 'local.txt')
        const refused = yield* Effect.flip(update.apply())
        assert.include(refused.message, 'local.txt')
        assert.include(refused.hint, 'jj')
        assert.strictEqual(yield* fs.readFileString(path.join(checkout, 'local.txt')), 'a local edit\n')
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
    60_000,
  )

  /** An origin cloned by jj into a checkout beside git, with one revision origin gained since. */
  const jjFixture = () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem
      const path = yield* Path.Path
      const root = yield* fs.makeTempDirectoryScoped({ prefix: 'notrecode-update-jj-held-' })
      const origin = path.join(root, 'origin')
      const checkout = path.join(root, 'checkout')
      yield* fs.makeDirectory(origin)
      yield* git(origin, 'init', '--quiet', '--initial-branch=main')
      yield* fs.writeFileString(path.join(origin, 'recorded.log'), 'tracked although a rule covers it\n')
      yield* commit(origin, 'README.md', 'chore: first revision')
      yield* jj(root, 'git', 'clone', '--colocate', origin, checkout)

      return { origin, checkout }
    })

  /**
   * Owner 2026-12-23: "we didnt update for a while??". A list our own test tool wrote was recorded by jj as a new file, and
   * 147 changes waited six hours behind it. The rule that ignores it does not untrack what jj already recorded.
   */
  it.effect(
    'a file an ignore rule covers never holds a jj update back; a new file and an edit to a tracked one still do',
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem
        const path = yield* Path.Path
        const { origin, checkout } = yield* jjFixture()
        const update = yield* make(checkout)
        const write = (file: string, text: string) => fs.writeFileString(path.join(checkout, file), text)
        yield* fs.makeDirectory(path.join(checkout, 'tool'))
        yield* write('tool/test files', 'a generated list\n')
        yield* commit(origin, 'one.txt', 'feat: one')
        assert.deepStrictEqual((yield* update.fetch()).changed, ['tool/test files'], 'recorded before any rule covered it')

        // The rule arrives after jj recorded the file, as on the installed checkout.
        yield* fs.writeFileString(path.join(checkout, '.git', 'info', 'exclude'), 'tool/\n*.log\n')
        const generated = yield* update.fetch()
        assert.deepStrictEqual(generated.changed, [])
        assert.isTrue(generated.canApply)

        yield* write('notes.txt', 'a person wrote this\n')
        assert.deepStrictEqual((yield* update.fetch()).changed, ['notes.txt'])
        yield* fs.remove(path.join(checkout, 'notes.txt'))
        yield* write('recorded.log', 'edited\n')
        assert.deepStrictEqual((yield* update.fetch()).changed, ['recorded.log'], 'an edit to a tracked file is a change, whatever the rules say')
        yield* write('recorded.log', 'tracked although a rule covers it\n')
        yield* fs.rename(path.join(checkout, 'README.md'), path.join(checkout, 'moved.log'))
        assert.isFalse((yield* update.fetch()).canApply, 'a tracked file moved under a rule is a change')
        yield* fs.rename(path.join(checkout, 'moved.log'), path.join(checkout, 'README.md'))

        const held = yield* jj(checkout, 'log', '--no-graph', '-r', '@', '-T', 'change_id')
        assert.strictEqual((yield* update.apply()).count, 1)
        assert.strictEqual(yield* jj(checkout, 'file', 'show', '-r', held, 'tool/test files'), 'a generated list', 'the file stays in its revision')
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
    60_000,
  )

  it.effect(
    'waits for a lock another process holds on the repository, also when jj only warns, and says so when it never frees',
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem
        const path = yield* Path.Path
        const { origin, checkout } = yield* jjFixture()
        yield* commit(origin, 'one.txt', 'feat: one')
        const lock = (name: string) => path.join(checkout, '.git', name)
        const waits = yield* Ref.make(0)
        // The holder lets go while the update waits for its second try.
        const updateWhile = (name: string) =>
          CheckoutUpdate.make({
            checkout,
            remote: 'origin',
            branch: 'main',
            whileBusy: Schedule.recurs(3).pipe(
              Schedule.tap(() =>
                Effect.andThen(
                  Ref.update(waits, n => n + 1),
                  Effect.ignore(fs.remove(lock(name))),
                ),
              ),
            ),
          })

        // jj exits 0 here: it fetched, and could not tell git, whose `origin/main` the update reads.
        for (const name of ['packed-refs.lock', 'refs/remotes/origin/main.lock']) {
          yield* commit(origin, `${name.length}.txt`, 'feat: another')
          yield* fs.writeFileString(lock(name), '')
          const update = yield* updateWhile(name)
          const before = (yield* update.status()).behind
          assert.isAbove((yield* update.fetch()).behind, before, name)
        }
        assert.strictEqual(yield* Ref.get(waits), 2)

        yield* fs.writeFileString(lock('HEAD.lock'), '')
        yield* (yield* updateWhile('HEAD.lock')).apply()
        assert.strictEqual(yield* git(checkout, 'rev-parse', 'HEAD'), yield* git(origin, 'rev-parse', 'HEAD'))

        yield* commit(origin, 'last.txt', 'feat: last')
        yield* fs.writeFileString(lock('packed-refs.lock'), '')
        const stuck = yield* Effect.flip((yield* CheckoutUpdate.make({ checkout, remote: 'origin', branch: 'main', whileBusy: Schedule.recurs(1) })).fetch())
        assert.include(stuck.message, 'locked by another process')
        assert.include(stuck.message, 'packed-refs.lock')
        assert.include(stuck.hint, 'delete it')
        assert.isTrue(yield* fs.exists(lock('packed-refs.lock')), "another process's lock is never removed")
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
    60_000,
  )

  it.effect(
    'a jj checkout that already has the newest commit is not fetched again; a new one, or a git ref left behind, is',
    () =>
      Effect.gen(function* () {
        const { origin, checkout } = yield* jjFixture()
        const real = yield* ChildProcessSpawner.ChildProcessSpawner
        const fetches = yield* Ref.make(0)
        const counted = ChildProcessSpawner.make(command =>
          ChildProcess.isStandardCommand(command) && command.command === 'jj' && command.args.join(' ').includes('git fetch')
            ? Effect.andThen(
                Ref.update(fetches, n => n + 1),
                real.spawn(command),
              )
            : real.spawn(command),
        )
        const update = yield* Effect.provideService(make(checkout), ChildProcessSpawner.ChildProcessSpawner, counted)
        const fetched = Effect.gen(function* () {
          yield* Ref.set(fetches, 0)
          const { behind } = yield* update.fetch()

          return { behind, fetches: yield* Ref.get(fetches) }
        })

        assert.deepStrictEqual(yield* fetched, { behind: 0, fetches: 0 }, 'nothing landed')
        yield* commit(origin, 'one.txt', 'feat: one')
        assert.deepStrictEqual(yield* fetched, { behind: 1, fetches: 1 }, 'one landed')
        assert.deepStrictEqual(yield* fetched, { behind: 1, fetches: 0 }, 'and is here already')

        const first = yield* git(checkout, 'rev-parse', 'HEAD')
        yield* git(checkout, 'update-ref', 'refs/remotes/origin/main', first)
        assert.strictEqual((yield* fetched).fetches, 1, 'git does not name the commit jj has')

        yield* commit(origin, 'two.txt', 'feat: two')
        yield* update.apply()
        assert.strictEqual(yield* git(checkout, 'rev-parse', 'HEAD'), yield* git(origin, 'rev-parse', 'HEAD'), 'an update takes the newest one')
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
    60_000,
  )

  /** jj drops an empty revision it moves off only when nothing describes it, and a person's settings can describe every one. */
  it.effect(
    'leaves no empty revision behind in a jj checkout whose settings describe every new one',
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem
        const path = yield* Path.Path
        const { origin, checkout } = yield* jjFixture()
        yield* jj(checkout, 'config', 'set', '--repo', 'templates.new_description', `'"wip"'`)
        const update = yield* make(checkout)
        const beside = jj(checkout, 'log', '--no-graph', '-r', 'all() ~ ::main@origin', '-T', 'description.first_line() ++ "|"')

        yield* commit(origin, 'one.txt', 'feat: one')
        yield* update.fetch()
        assert.isNull((yield* update.apply()).problem)
        yield* commit(origin, 'two.txt', 'feat: two')
        yield* update.fetch()
        assert.isNull((yield* update.apply()).problem)
        assert.strictEqual(yield* beside, '|', 'only the working copy')

        yield* fs.writeFileString(path.join(checkout, 'mine.txt'), 'mine')
        yield* commit(origin, 'three.txt', 'feat: three')
        yield* update.fetch()
        yield* update.keep()
        assert.isNull((yield* update.apply()).problem)
        assert.sameMembers((yield* beside).split('|'), ['', '', 'wip: local changes set aside to update NOTREcode'], 'and what a person asked to keep')
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
    30_000,
  )

  /** Owner 2026-12-18: the panel's Keep and Drop replace the `jj commit` / `jj restore` a person had to type. */
  it.effect(
    "keeps a jj working copy's changes in a revision beside it, or drops them only when confirmed, then the update applies",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem
        const path = yield* Path.Path
        const root = yield* fs.makeTempDirectoryScoped({ prefix: 'notrecode-update-jj-keep-' })
        const origin = path.join(root, 'origin')
        const checkout = path.join(root, 'checkout')
        yield* fs.makeDirectory(origin)
        yield* git(origin, 'init', '--quiet', '--initial-branch=main')
        yield* commit(origin, 'README.md', 'chore: first revision')
        yield* jj(root, 'git', 'clone', '--colocate', origin, checkout)
        yield* commit(origin, 'one.txt', 'feat: one')
        const update = yield* make(checkout)

        yield* fs.writeFileString(path.join(checkout, 'local.txt'), 'kept\n')
        assert.deepStrictEqual((yield* update.fetch()).changed, ['local.txt'])
        const kept = yield* update.keep()
        assert.deepStrictEqual(kept.files, ['local.txt'])
        assert.isTrue(kept.status.canApply, 'the update can move the checkout once the changes are set aside')
        assert.isFalse(yield* fs.exists(path.join(checkout, 'local.txt')))
        assert.strictEqual(yield* jj(checkout, 'file', 'show', '-r', kept.kept, 'local.txt'), 'kept')
        assert.include(kept.reapply, kept.kept)

        yield* fs.writeFileString(path.join(checkout, 'README.md'), 'dropped\n')
        const preview = yield* update.drop({})
        assert.isFalse(preview.applied)
        assert.deepStrictEqual(preview.files, ['README.md'])
        assert.strictEqual(yield* fs.readFileString(path.join(checkout, 'README.md')), 'dropped\n', 'a drop without confirm changes nothing')
        const dropped = yield* update.drop({ confirm: true })
        assert.isTrue(dropped.applied)
        assert.isTrue(dropped.status.canApply)
        assert.strictEqual(yield* fs.readFileString(path.join(checkout, 'README.md')), 'chore: first revision\n')

        assert.strictEqual((yield* update.apply()).count, 1)
        assert.strictEqual(yield* jj(checkout, 'file', 'show', '-r', kept.kept, 'local.txt'), 'kept', 'the kept revision outlives the update')
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
    60_000,
  )

  it.effect(
    "stashes a git checkout's edits or drops them only when confirmed, then the update fast-forwards",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem
        const path = yield* Path.Path
        const { checkout } = yield* fixture(['feat: upstream'])
        const update = yield* make(checkout)
        yield* fs.writeFileString(path.join(checkout, 'README.md'), 'kept\n')
        assert.deepStrictEqual((yield* update.fetch()).changed, ['README.md'])
        const kept = yield* update.keep()
        assert.isTrue(kept.status.canApply)
        assert.strictEqual(yield* fs.readFileString(path.join(checkout, 'README.md')), 'chore: first revision\n')
        assert.match(kept.reapply, /^git stash apply [0-9a-f]{8}$/u)

        yield* fs.writeFileString(path.join(checkout, 'README.md'), 'dropped\n')
        assert.isFalse((yield* update.drop({})).applied)
        assert.strictEqual(yield* fs.readFileString(path.join(checkout, 'README.md')), 'dropped\n')
        assert.isTrue((yield* update.drop({ confirm: true })).status.canApply)
        assert.strictEqual(yield* fs.readFileString(path.join(checkout, 'README.md')), 'chore: first revision\n')
        assert.strictEqual((yield* update.apply()).count, 1)
        assert.include(yield* git(checkout, 'stash', 'list'), 'wip: local changes set aside to update NOTREcode')
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
    30_000,
  )

  /**
   * Panel audit 2026-12-05: a test host ran notrecode from an unpacked directory, and the panel's headline was git's raw
   * `rev-parse` failure. A directory that is not a checkout answers as `unavailable`, with the setting that names one.
   */
  it.effect(
    'answers a directory that is not a git checkout as unavailable with the next step, never as a git failure',
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem
        const directory = yield* fs.makeTempDirectoryScoped({ prefix: 'notrecode-update-plain-' })
        const update = yield* make(directory)
        const status = yield* update.status()
        assert.isNull(status.checkout)
        assert.isFalse(status.canApply)
        assert.include(status.unavailable ?? '', 'is not a git checkout')
        assert.include(status.unavailable ?? '', 'notre config set plugin-manager.updates')
        assert.notInclude(status.unavailable ?? '', 'rev-parse')
        const fetched = yield* update.fetch()
        assert.strictEqual(fetched.unavailable, status.unavailable)
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
    30_000,
  )

  /**
   * Owner r26 #5: Settings › General names the version, the commit (linked) and when it was made, from one operation.
   * Panels walk: the page came from the release repository whatever the checkout followed, so it is derived from the
   * remote the checkout follows now, and stays plain when that remote is not GitHub.
   */
  it.effect(
    'names the version, the checkout commit with the page of the remote it follows, and its time',
    () =>
      Effect.gen(function* () {
        const { checkout } = yield* fixture([])
        const head = yield* git(checkout, 'rev-parse', 'HEAD')
        // The fixture's origin is a path on this machine: there is no page to open, so the id is plain text.
        const local = yield* (yield* make(checkout)).version()
        assert.strictEqual(local.source, 'checkout')
        assert.strictEqual(local.commit, head)
        assert.isNull(local.commitUrl)
        assert.isNull((yield* (yield* make(checkout)).status()).checkout?.repositoryUrl)

        yield* git(checkout, 'remote', 'set-url', 'origin', 'git@github.com:astahmer/notrecode.git')
        const github = yield* make(checkout)
        assert.strictEqual((yield* github.status()).checkout?.repositoryUrl, 'https://github.com/astahmer/notrecode')
        const version = yield* github.version()
        assert.strictEqual(version.commitUrl, `https://github.com/astahmer/notrecode/commit/${head}`)
        assert.match(version.releasedAt ?? '', /^\d{4}-\d{2}-\d{2}T/u)
        assert.match(version.version, /^\d+\.\d+\.\d+/u)
        const none = yield* (yield* make(null)).version()
        assert.deepStrictEqual([none.source, none.commit, none.commitUrl, none.releasedAt], ['unknown', null, null, null])
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
    30_000,
  )

  it.effect(
    'names the revision the server started on when the checkout moved before anybody asked',
    () =>
      Effect.gen(function* () {
        const { checkout } = yield* fixture([])
        const startedOn = yield* git(checkout, 'rev-parse', 'HEAD')
        const update = yield* CheckoutUpdate.make({ checkout, remote: 'origin', branch: 'main', startedOn })
        yield* git(checkout, 'commit', '--quiet', '--allow-empty', '-m', 'fix: landed after the start')
        assert.strictEqual((yield* update.version()).commit, startedOn)
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
    30_000,
  )

  it.effect(
    'lists the commits the checkout holds that the server does not run yet, skipping empty commits',
    () =>
      Effect.gen(function* () {
        const { origin, checkout } = yield* fixture([])
        const update = yield* CheckoutUpdate.make({
          checkout,
          remote: 'origin',
          branch: 'main',
          restartPlan: Effect.succeed({ by: 1234, whenIdle: false }),
        })
        // The server read its running commit at boot, before the checkout moved.
        yield* update.version()
        yield* commit(origin, 'one.txt', 'feat: one')
        yield* git(checkout, 'fetch', '--quiet', 'origin')
        yield* git(checkout, 'merge', '--ff-only', '--quiet', 'origin/main')
        yield* commit(checkout, 'local.txt', 'fix: local')
        yield* git(checkout, 'commit', '--quiet', '--allow-empty', '-m', 'chore: empty')

        const status = yield* update.status()
        assert.strictEqual(status.restart, 2, 'the empty commit is not counted')
        assert.deepStrictEqual(
          status.notRunning.map(revision => revision.subject),
          ['fix: local', 'feat: one'],
        )
        assert.deepStrictEqual(status.restartPlan, { by: 1234, whenIdle: false })
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
    30_000,
  )

  /** The panel is how a land wrongly judged to need no restart gets noticed, so its count never asks that judgement. */
  it.effect(
    'still lists a commit the server does not run when the land asked for no restart',
    () =>
      Effect.gen(function* () {
        const { origin, checkout } = yield* fixture([])
        const update = yield* make(checkout)
        yield* update.version()
        yield* commit(origin, 'knip.jsonc', 'chore: only a check setting')
        yield* git(checkout, 'fetch', '--quiet', 'origin')
        yield* git(checkout, 'merge', '--ff-only', '--quiet', 'origin/main')

        const reach = yield* LandPolicy.reachOf({ files: ['knip.jsonc'], hot: false, covers: () => Effect.succeed(false) })
        assert.strictEqual(reach, 'nothing', 'no restart is scheduled for it')
        const status = yield* update.status()
        assert.strictEqual(status.restart, 1)
        assert.deepStrictEqual(
          status.notRunning.map(revision => revision.subject),
          ['chore: only a check setting'],
        )
        assert.isNull(status.restartPlan, 'and nothing claims a restart is coming')
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
    30_000,
  )

  /**
   * A live recording (2026-12-19, 5 min idle) read `installation.updates` again after every land twice for one change: the
   * refs moving, then the fetch that moved them finishing. The background fetch every 3 minutes, and the build an update
   * finishes after the checkout already moved, read it again with nothing changed.
   */
  it.live(
    'a fetch is one installation.watch event when it moves the remote branch, and none when it brings nothing',
    () =>
      Effect.gen(function* () {
        const { origin, checkout } = yield* fixture([])
        const update = yield* make(checkout)
        const events = yield* Queue.unbounded<number>()
        yield* Effect.forkScoped(Stream.runForEach(update.changes, event => Queue.offer(events, event.at)))
        const quiet = Queue.take(events).pipe(Effect.timeout('1 second'), Effect.option)
        const fs = yield* FileSystem.FileSystem
        const path = yield* Path.Path
        // The watch goes live a few turns after the fork: a drop preview, which moves no ref, says when it listens.
        yield* fs.writeFileString(path.join(checkout, 'README.md'), 'edited\n')
        yield* Effect.raceFirst(Queue.take(events), Effect.repeat(update.drop({}), Schedule.spaced('250 millis')))
        yield* git(checkout, 'checkout', '--', 'README.md')
        yield* Effect.repeat(quiet, { until: Option.isNone })

        yield* commit(origin, 'landed.txt', 'feat: landed')
        yield* update.fetch()
        assert.isTrue(Option.isSome(yield* quiet), 'a fetch that moved the remote branch is an event')
        assert.isTrue(Option.isNone(yield* quiet), 'the fetch that moved the branch is one event, not one more when it finishes')

        yield* update.fetch()
        assert.isTrue(Option.isNone(yield* quiet), 'a fetch that brought nothing is no event')
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
    30_000,
  )

  it.live(
    'a branch that moves before the watchers are on is still one installation.watch event',
    () =>
      Effect.gen(function* () {
        const { checkout } = yield* fixture([])
        const fs = yield* FileSystem.FileSystem
        const path = yield* Path.Path
        yield* git(checkout, 'commit', '--quiet', '--allow-empty', '-m', 'feat: landed meanwhile')
        const next = yield* git(checkout, 'rev-parse', 'HEAD')
        yield* git(checkout, 'reset', '--quiet', '--soft', 'HEAD~1')
        // The branch moves after the first count and just before either watcher starts, so no file event tells of it.
        const moved = fs.writeFileString(path.join(checkout, '.git', 'refs', 'heads', 'main'), next)
        const late = FileSystem.FileSystem.of({ ...fs, watch: () => Stream.unwrap(Effect.as(moved, Stream.never)) })
        const update = yield* make(checkout).pipe(Effect.provideService(FileSystem.FileSystem, late))
        assert.lengthOf(yield* update.changes.pipe(Stream.take(1), Stream.runCollect), 1)
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
    30_000,
  )

  /** Every shape a checkout's remote takes, and the two that name no GitHub page. */
  it.effect('derives the repository page from the remote a checkout follows, and nothing off GitHub', () =>
    Effect.sync(() => {
      const page = 'https://github.com/astahmer/notrecode'
      assert.strictEqual(CheckoutUpdate.webRepository('git@github.com:astahmer/notrecode.git'), page)
      assert.strictEqual(CheckoutUpdate.webRepository('https://github.com/astahmer/notrecode.git'), page)
      assert.strictEqual(CheckoutUpdate.webRepository('https://github.com/astahmer/notrecode'), page)
      assert.strictEqual(CheckoutUpdate.webRepository('ssh://git@github.com/astahmer/notrecode.git'), page)
      assert.strictEqual(CheckoutUpdate.webRepository('git://github.com/astahmer/notrecode.git/'), page)
      assert.isNull(CheckoutUpdate.webRepository('git@gitlab.com:astahmer/notrecode.git'))
      assert.isNull(CheckoutUpdate.webRepository('/srv/notrecode'))
      assert.isNull(CheckoutUpdate.webRepository(''))
    }),
  )
})
