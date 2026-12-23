import { assert, describe, it } from '@effect/vitest'
import { Effect, FileSystem, Path, Stream } from 'effect'
import { ChildProcess, ChildProcessSpawner } from 'effect/process'
import { liveTimeout, notreCli, openLiveSession, openSettings, platform, seeText, seeVisible, settingsTab, type Viewport } from '@notrecode/web-plugin/testing'

/**
 * Owner round 26 (item 5): a notrecode fork, first-class. The installation watches a fork whose upstream released v0.2.0
 * and landed a security fix: the status bar's `Upstream · 3` (the update chip's fork variant) says why in its tip and opens
 * Settings › General › Fork, which shows the fork against upstream, why to sync and upstream's changelog; a phone reads
 * the same card in the Settings sheet.
 */
const desktop: Viewport = { name: 'desktop', width: 1280, height: 800 }
const phone: Viewport = { name: 'phone', width: 390, height: 844, touch: true }

const git = (cwd: string, ...args: ReadonlyArray<string>) =>
  Effect.scoped(
    Effect.gen(function* () {
      const spawner = yield* ChildProcessSpawner.ChildProcessSpawner
      const handle = yield* spawner.spawn(
        ChildProcess.make(
          'git',
          ['-c', 'user.name=Ada', '-c', 'user.email=ada@example.invalid', '-c', 'commit.gpgsign=false', '-c', 'tag.gpgsign=false', ...args],
          {
            cwd,
            stdin: 'ignore',
          },
        ),
      )
      const [code, output] = yield* Effect.all([handle.exitCode, handle.all.pipe(Stream.decodeText, Stream.mkString)], { concurrency: 'unbounded' })
      if (Number(code) !== 0) return yield* Effect.die(new Error(`git ${args.join(' ')} exited ${code}: ${output}`))

      return output
    }),
  )

/** Upstream, the person's fork of it and their checkout with work of its own; upstream then moves on and is fetched. */
const forkFixture = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem
  const path = yield* Path.Path
  const root = yield* fs.makeTempDirectoryScoped({ prefix: 'notrecode-fork-web-' })
  const upstream = path.join(root, 'upstream')
  const checkout = path.join(root, 'notrecode')
  const commit = (repository: string, file: string, message: string) =>
    Effect.gen(function* () {
      yield* fs.writeFileString(path.join(repository, file), `${message}\n`)
      yield* git(repository, 'add', '.')
      yield* git(repository, 'commit', '--quiet', '-m', message)
    })
  yield* fs.makeDirectory(upstream)
  yield* git(upstream, 'init', '--quiet', '--initial-branch=main')
  yield* commit(upstream, 'README.md', 'chore: first revision')
  yield* git(root, 'clone', '--quiet', '--bare', upstream, path.join(root, 'fork.git'))
  yield* git(root, 'clone', '--quiet', path.join(root, 'fork.git'), checkout)
  yield* commit(checkout, 'mine.ts', 'feat: my own panel')
  yield* commit(upstream, 'tabs.ts', 'feat(web): tab hovercards under the tab, only when the title is cut')
  yield* commit(upstream, 'paths.ts', 'fix(security): escape served paths')
  yield* git(upstream, 'tag', 'v0.2.0')
  yield* commit(upstream, 'notes.md', 'docs: release notes for 0.2.0')
  yield* git(checkout, 'remote', 'add', 'upstream', upstream)
  yield* git(checkout, 'fetch', '--quiet', '--tags', 'upstream', 'main')

  return checkout
})

describe('web: fork sync', () => {
  it.layer(platform, { excludeTestServices: true })(it => {
    it.effect(
      'the status bar says a sync is due and why, and Settings › Fork shows the fork against upstream with its changelog',
      () =>
        Effect.gen(function* () {
          const checkout = yield* forkFixture
          const path = yield* Path.Path
          const { paths, open, home, pageErrors } = yield* openLiveSession('[]', {
            artifacts: path.resolve(import.meta.dirname, '..', 'artifacts'),
          })
          yield* FileSystem.FileSystem.pipe(Effect.flatMap(fs => fs.makeDirectory(paths.artifacts, { recursive: true })))
          yield* notreCli(home, ['config', 'set', 'fork-sync.checkout', checkout])
          const page = yield* open(desktop)
          const chip = '[data-fork-sync="chip"]'
          yield* seeVisible(page, chip, 30_000)
          assert.strictEqual(yield* Effect.promise(() => page.locator(chip).textContent()), 'Upstream · 3')
          yield* Effect.promise(() => page.locator(chip).hover())
          yield* seeText(page, '[data-shell-tip]', '1 security fix landed upstream · Upstream released v0.2.0')
          yield* paths.shoot(page, 'desktop-chip.png')

          yield* Effect.promise(() => page.locator(chip).click())
          yield* seeVisible(page, '#fork-sync [data-fork="headline"]', 30_000)
          yield* seeText(page, '#fork-sync [data-fork="headline"]', '1 revision ahead of, 3 behind upstream/main')
          yield* seeText(page, '#fork-sync [data-fork="kind"]', 'Fork of upstream')
          yield* seeVisible(page, '#fork-sync [data-fork-section="security"]')
          yield* Effect.promise(() => page.locator('#fork-sync [data-fork-action="preview"]').click())
          yield* seeText(page, '#fork-sync [data-fork="preview"]', 'No conflicts.')
          yield* paths.shoot(page, 'desktop-settings.png')
          yield* Effect.promise(() => page.close())

          const small = yield* open(phone)
          yield* openSettings(small, phone)
          yield* settingsTab(small, 'Fork')
          yield* seeText(small, '#fork-sync [data-fork="headline"]', '1 revision ahead of, 3 behind upstream/main')
          yield* paths.shoot(small, 'phone-settings.png')
          assert.deepStrictEqual(pageErrors, [])
        }).pipe(Effect.scoped),
      liveTimeout,
    )
  })
})
