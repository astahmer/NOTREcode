import * as NodeServices from '@effect/platform-node/NodeServices'
import { assert, describe, it } from '@effect/vitest'
import { SourcePin } from '@notrecode/host/source-revision'
import { Effect, FileSystem, Path, Stream } from 'effect'
import { ChildProcess } from 'effect/process'
import { followLand } from '../src/auto-restart.ts'
import { CheckoutUpdate } from '../src/checkout-update.ts'
import { CutMove } from '../src/cut-move.ts'
import { Sources } from '../src/sources.ts'

/**
 * An update cut in the middle of its move (a killed process, a full disk) leaves a checkout made of two revisions. The
 * marker the update writes first finishes the move from outside, with none of the checkout's own code. git and jj are
 * real and the cut is real: git is killed by its own checkout filter at one file, jj stops at a directory it cannot write.
 */

const git = (cwd: string, ...args: ReadonlyArray<string>) =>
  Sources.runCommand({
    command: 'git',
    args: ['-c', 'user.name=Ada', '-c', 'user.email=ada@example.invalid', '-c', 'commit.gpgsign=false', ...args],
    cwd,
    hint: 'git is required for this test',
  })

const sh = (marker: string) => Sources.runCommand({ command: 'sh', args: [marker], cwd: '/', hint: 'the marker finishes the move' })

const files = ['a.txt', 'b.txt', 'c.txt', 'z/last.txt']

/** An origin whose second revision changes every file, and a checkout on the first, in a directory a shell must quote. */
const fixture = Effect.fn('cut move fixture')(function* (vcs: 'git' | 'jj', withCommand = false) {
  const fs = yield* FileSystem.FileSystem
  const path = yield* Path.Path
  const root = path.join(yield* fs.makeTempDirectoryScoped({ prefix: 'notrecode-cut-' }), "it's here")
  const origin = path.join(root, 'origin')
  const checkout = path.join(root, 'checkout')
  yield* fs.makeDirectory(path.join(origin, 'z'), { recursive: true })
  yield* git(origin, 'init', '--quiet', '--initial-branch=main')
  const revision = Effect.fn('cut move revision')(function* (content: string) {
    for (const file of [...files, 'pnpm-lock.yaml']) yield* fs.writeFileString(path.join(origin, file), `${content}\n`)
    yield* git(origin, 'add', '.')
    yield* git(origin, 'commit', '--quiet', '-m', content)
    return yield* git(origin, 'rev-parse', 'HEAD')
  })
  const from = yield* revision('old')
  if (vcs === 'git') yield* git(root, 'clone', '--quiet', origin, checkout)
  else yield* Sources.runCommand({ command: 'jj', args: ['git', 'clone', '--colocate', origin, checkout], cwd: root, hint: 'jj is required for this test' })
  if (withCommand) {
    yield* fs.makeDirectory(path.join(origin, 'apps/cli'), { recursive: true })
    yield* fs.writeFileString(path.join(origin, 'apps/cli/build.ts'), '')
  }
  const to = yield* revision('new')
  yield* git(checkout, 'config', 'user.name', 'Ada')
  yield* git(checkout, 'config', 'user.email', 'ada@example.invalid')
  // git removes a file before it writes the new one, so the one it was cut at is gone.
  const contents = Effect.forEach(files, file =>
    fs.readFileString(path.join(checkout, file)).pipe(
      Effect.map(content => content.trim()),
      Effect.orElseSucceed(() => 'gone'),
    ),
  )
  const installed = path.join(root, 'installed')

  return { checkout, from, to, contents, installed, marker: path.join(checkout, '.git', CutMove.file) }
})

const make = (options: { readonly checkout: string; readonly install: ReadonlyArray<string> }) =>
  CheckoutUpdate.make({ ...options, remote: 'origin', branch: 'main', lockWait: 2 })

/** git writes files in path order and runs this filter for each: at `c.txt` it kills git itself, as a lost process would. */
const killGitAt = Effect.fn('cut git move')(function* (checkout: string) {
  const fs = yield* FileSystem.FileSystem
  const path = yield* Path.Path
  yield* fs.writeFileString(path.join(checkout, '.git', 'info', 'attributes'), '*.txt filter=cut\n')
  // git may run a filter through a shell of its own: only a parent that is git is ever killed.
  const filter = path.join(checkout, '.git', 'cut.sh')
  yield* fs.writeFileString(
    filter,
    [
      'if [ "$1" = c.txt ]; then',
      '  for pid in $PPID $(ps -o ppid= -p $PPID); do',
      '    case "$(ps -o comm= -p $pid)" in git | */git) kill -9 $pid; exit 1 ;; esac',
      '  done',
      'fi',
      'cat',
      '',
    ].join('\n'),
  )
  yield* git(checkout, 'config', 'filter.cut.smudge', 'sh .git/cut.sh %f')
  yield* git(checkout, 'config', 'filter.cut.clean', 'cat')

  return git(checkout, 'config', '--unset', 'filter.cut.smudge')
})

describe('an update cut in the middle of its move', () => {
  it('leaves its marker where a pinned server looks for it before it loads the checkout', () => {
    assert.strictEqual(CutMove.file, SourcePin.cutMoveFile)
  })

  it.effect(
    'git: leaves a marker that finishes the move and the install, and keeps an edit made after the cut',
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem
        const path = yield* Path.Path
        const { checkout, from, to, contents, installed, marker } = yield* fixture('git')
        const heal = yield* killGitAt(checkout)
        const update = yield* make({ checkout, install: ['touch', installed] })
        yield* Effect.flip(update.apply())

        assert.deepStrictEqual(yield* contents, ['new', 'new', 'gone', 'old'], 'the checkout really is made of two revisions')
        assert.strictEqual(yield* git(checkout, 'rev-parse', 'HEAD'), from)
        assert.isTrue(yield* fs.exists(marker))
        assert.isNull((yield* update.status()).blocked, 'its own half-written files are no local changes')

        yield* heal
        // The killed git left its lock. While a git that may hold it works in the checkout, nobody removes it.
        const lock = path.join(checkout, '.git', 'index.lock')
        assert.isTrue(yield* fs.exists(lock))
        yield* Effect.scoped(
          Effect.gen(function* () {
            const holder = yield* ChildProcess.make('git', ['-c', 'alias.hold=!echo held; sleep 8', 'hold'], { cwd: checkout })
            yield* holder.stdout.pipe(Stream.take(1), Stream.runDrain)
            const locked = yield* Effect.flip(sh(marker))
            assert.include(`${locked.message} ${locked.hint}`, 'index.lock')
          }),
        )
        assert.isTrue(yield* fs.exists(lock), "a living process's lock is never removed")
        assert.isTrue(yield* fs.exists(marker), 'a repair that failed is still to do')
        assert.isFalse(yield* fs.exists(installed))

        yield* fs.writeFileString(path.join(checkout, 'a.txt'), 'edited after the cut\n')
        yield* sh(marker)
        assert.deepStrictEqual(yield* contents, ['new', 'new', 'new', 'new'])
        assert.strictEqual(yield* git(checkout, 'rev-parse', 'HEAD'), to)
        assert.strictEqual(yield* git(checkout, 'show', 'stash@{0}:a.txt'), 'edited after the cut')
        assert.isTrue(yield* fs.exists(installed), 'the install the cut move never reached ran')
        assert.isFalse(yield* fs.exists(marker))
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
    30_000,
  )

  it.effect(
    'jj: leaves a marker that finishes the move and the install',
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem
        const path = yield* Path.Path
        const { checkout, to, contents, installed, marker } = yield* fixture('jj')
        const blocked = path.join(checkout, 'z')
        yield* fs.chmod(blocked, 0o555)
        const update = yield* make({ checkout, install: ['touch', installed] })
        yield* Effect.flip(update.apply()).pipe(Effect.ensuring(Effect.ignore(fs.chmod(blocked, 0o755))))

        assert.include(yield* contents, 'old', 'the move did not reach every file')
        assert.isTrue(yield* fs.exists(marker))
        yield* sh(marker)
        assert.deepStrictEqual(yield* contents, ['new', 'new', 'new', 'new'])
        assert.strictEqual(yield* git(checkout, 'rev-parse', 'HEAD'), to)
        assert.isTrue(yield* fs.exists(installed))
        assert.isFalse(yield* fs.exists(marker))
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
    30_000,
  )

  it.effect(
    'jj: the first automatic look after a timed-out move builds the command without another land',
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem
        const { checkout, from, to, installed, marker } = yield* fixture('jj', true)
        const path = yield* Path.Path
        const dist = path.join(checkout, 'apps/cli/dist')
        const built = path.join(dist, '.source-commit')
        const install = ['touch', installed]
        const update = yield* CheckoutUpdate.make({
          checkout,
          remote: 'origin',
          branch: 'main',
          install,
          build: [
            'sh',
            '-c',
            'test -f "$1" && mkdir -p "$2" && touch "$2/notre.mjs" && git rev-parse HEAD > "$2/.source-commit"',
            'build',
            installed,
            dist,
          ],
        })
        assert.strictEqual((yield* update.fetch()).behind, 1)
        // Recreate the boundary deterministically: the caller has stopped waiting, but jj completes the move.
        yield* fs.writeFileString(marker, CutMove.script({ directory: checkout, marker, vcs: 'jj', from, to, install, lockWait: 2 }))
        assert.isFalse(yield* update.readyToRestart, 'the marker alone blocks a restart')
        yield* Sources.runCommand({
          command: 'jj',
          args: ['new', '--config', 'templates.new_description=""', to],
          cwd: checkout,
          hint: 'jj is required for this test',
        })
        assert.strictEqual(yield* git(checkout, 'rev-parse', 'HEAD'), to)
        assert.isFalse(yield* fs.exists(built))
        const status = yield* update.fetch()
        assert.strictEqual(status.behind, 0)
        assert.isTrue(yield* fs.exists(marker))
        yield* followLand({ fetch: Effect.succeed(status), apply: update.apply() })
        assert.isFalse(yield* fs.exists(marker))
        assert.strictEqual((yield* fs.readFileString(built)).trim(), to)
        assert.isTrue(yield* update.readyToRestart)
        assert.isFalse((yield* update.fetch()).canApply, 'the next look has nothing left to repair')
        yield* fs.writeFileString(built, from)
        assert.isFalse(yield* update.readyToRestart, 'an older command blocks a restart even without a marker')
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
    30_000,
  )

  it.effect(
    'an install that failed keeps the marker, and the next update finishes it although nothing landed since',
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem
        const { checkout, from, to, installed, marker } = yield* fixture('git')
        const update = yield* make({ checkout, install: ['test', '-f', installed] })
        const first = yield* update.apply()
        assert.isNotNull(first.problem)
        assert.isTrue(yield* fs.exists(marker), 'the source moved and its dependencies did not')
        assert.include((yield* Effect.flip(update.apply())).hint, marker)

        yield* fs.writeFileString(installed, '')
        const second = yield* update.apply()
        assert.isNull(second.problem)
        assert.isFalse(yield* fs.exists(marker))
        assert.isTrue(from.startsWith(second.from) && to.startsWith(second.to))
        assert.strictEqual(second.count, 1)
        assert.include(second.files ?? [], 'a.txt')
        assert.include((yield* Effect.flip(update.apply())).message, 'already at', 'a finished update leaves nothing to finish')
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
    30_000,
  )
})
