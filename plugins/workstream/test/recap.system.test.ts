import * as NodeServices from '@effect/platform-node/NodeServices'
import { assert, describe, it } from '@effect/vitest'
import { contribute } from '@notrecode/kernel/contribution'
import { makeKernel } from '@notrecode/kernel/kernel'
import { definePlugin } from '@notrecode/kernel/plugin'
import { toolsExposed } from '@notrecode/runtime-contracts/exposure'
import { SqlitePlatform } from '@notrecode/storage-sqlite'
import { Effect, FileSystem, Path, Stream } from 'effect'
import { ChildProcess, ChildProcessSpawner } from 'effect/process'
import { workstreamChangelog, workstreamCheck, workstreamRecap } from '../src/contracts.ts'
import { workstreamPlugin } from '../src/plugin.ts'

/**
 * The recap and the changelog as operations over a real jj repository (cross-process: the plugin reads jj itself): one
 * command each, from the same landed trailers and work files, and the check the lander shares. Each test builds its own
 * repository, so each carries the 30 s budget its `jj` calls need on a loaded machine.
 */

const exposureBase = definePlugin({
  id: 'exposure-base',
  version: '1.0.0',
  operations: [toolsExposed],
  setup: Effect.succeed([contribute(toolsExposed).impl({ name: 'base', strength: 'default', run: () => Effect.succeed([]) })]),
})

const scratchRepository = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem
  const path = yield* Path.Path
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner
  const root = yield* fs.makeTempDirectoryScoped()
  const config = path.join(root, '..', `${path.basename(root)}-jj.toml`)
  yield* fs.writeFileString(config, 'user.name = "Test"\nuser.email = "test@example.invalid"\n')
  const jj = (...args: ReadonlyArray<string>) =>
    Effect.scoped(
      Effect.gen(function* () {
        const handle = yield* spawner.spawn(ChildProcess.make('jj', args, { cwd: root, stdin: 'ignore', env: { JJ_CONFIG: config }, extendEnv: true }))
        const [stdout] = yield* Effect.all([Stream.decodeText(handle.stdout).pipe(Stream.mkString), Stream.decodeText(handle.stderr).pipe(Stream.mkString)], {
          concurrency: 2,
        })
        assert.strictEqual(Number(yield* handle.exitCode), 0, `jj ${args.join(' ')}`)

        return stdout.trim()
      }),
    )
  const write = (name: string, lines: ReadonlyArray<string>) =>
    Effect.flatMap(fs.makeDirectory(path.join(root, 'plans'), { recursive: true }), () => fs.writeFileString(path.join(root, 'plans', name), lines.join('\n')))
  /** A fixed committer date, so a window asked for by date is the same window on every run. */
  const at = (timestamp: string) => ['--config', `debug.commit-timestamp="${timestamp}"`]
  yield* jj('git', 'init')
  yield* write('web.md', ['---', 'work: workstream', 'id: ws000001', 'audience: user', '---', '# Web parity'])
  yield* write('files.md', [
    '---',
    'work: plan',
    'id: pn000001',
    'workstream: ws000001',
    '---',
    '# Files panel',
    '- [ ] Highlight ^aaaa0001',
    '- [ ] Edit ^aaaa0002',
  ])
  yield* jj('commit', '-m', 'docs: the files plan', ...at('2026-12-18T09:00:00Z'))
  yield* jj('bookmark', 'create', 'base', '-r', '@-')
  yield* jj('commit', '-m', 'feat: highlight\n\nWork-Done: aaaa0001\nChangelog: Files highlights the lines a change touched.', ...at('2026-12-18T10:00:00Z'))
  yield* jj('commit', '-m', 'feat: half of edit\n\nWork-Item: aaaa0002', ...at('2026-12-19T10:00:00Z'))
  yield* jj('commit', '-m', 'chore: tidy', ...at('2026-12-20T10:00:00Z'))
  yield* jj('bookmark', 'create', 'main', '-r', '@-')
  yield* jj('config', 'set', '--repo', 'revset-aliases."trunk()"', 'main')
  const linked = yield* jj('log', '--no-graph', '-r', 'main-', '-T', 'commit_id')
  const tidy = yield* jj('log', '--no-graph', '-r', 'main', '-T', 'commit_id')
  const highlight = yield* jj('log', '--no-graph', '-r', 'main--', '-T', 'commit_id')
  // One commit off `main`, older than every commit on it: a date asked for before it is the case a window must not
  // start from, since that commit is on no line to `main`.
  yield* jj('new', 'main', '-m', 'chore: side note', ...at('2026-12-17T09:00:00Z'))
  yield* jj('new', 'main', '-m', 'feat: not landed\n\nWork-Item: zzzz0009', ...at('2026-12-20T11:00:00Z'))

  return {
    root,
    database: path.join(yield* fs.makeTempDirectoryScoped(), 'workstream.db'),
    linked,
    tidy,
    highlight,
    base: yield* jj('log', '--no-graph', '-r', 'base', '-T', 'commit_id'),
  }
})

describe('workstream recap and changelog over jj', () => {
  it.effect(
    'computes the recap and the changelog of a window from trailers, and the check names an unknown id about to land',
    () =>
      Effect.gen(function* () {
        const scratch = yield* scratchRepository
        yield* Effect.gen(function* () {
          const kernel = yield* makeKernel([exposureBase, workstreamPlugin()])
          const recap = yield* kernel.invoke(workstreamRecap, { root: scratch.root, from: 'base', to: 'main' })
          assert.strictEqual(recap.to, scratch.tidy)
          assert.deepStrictEqual(
            recap.items.map(item => [item.id, item.state, item.workstreamTitle, item.planTitle, item.revisions]),
            [
              ['aaaa0001', 'done', 'Web parity', 'Files panel', [scratch.highlight]],
              ['aaaa0002', 'partial', 'Web parity', 'Files panel', [scratch.linked]],
            ],
          )
          assert.deepStrictEqual(recap.unattributed, [scratch.tidy])
          const again = yield* kernel.invoke(workstreamRecap, { root: scratch.root, from: 'base', to: 'main' })
          assert.strictEqual(JSON.stringify(again), JSON.stringify(recap), 'the same tips give the same bytes')

          const changelog = yield* kernel.invoke(workstreamChangelog, { root: scratch.root, from: 'base', to: 'main' })
          assert.deepStrictEqual(
            changelog.lines.map(line => [line.text, line.source, line.items]),
            [
              ['Files highlights the lines a change touched.', 'trailer', ['aaaa0001']],
              ['half of edit', 'subject', ['aaaa0002']],
            ],
          )
          assert.deepStrictEqual(changelog.missing, [scratch.linked, scratch.tidy])

          const check = yield* kernel.invoke(workstreamCheck, { root: scratch.root })
          assert.strictEqual(check.files, 2)
          assert.deepStrictEqual(
            check.issues.filter(issue => issue.severity === 'error').map(issue => [issue.rule, issue.message.split(' ')[0]]),
            [['unknown-id', 'zzzz0009']],
          )
        }).pipe(Effect.provide(SqlitePlatform.node({ filename: scratch.database })))
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
    // One `git init`, five commits and ten `jj log` reads per test: a loaded machine takes more than the 10 s default.
    30_000,
  )

  it.effect(
    'names by a date the last commit of the line landed before it, for either tip',
    () =>
      Effect.gen(function* () {
        const scratch = yield* scratchRepository
        yield* Effect.gen(function* () {
          const kernel = yield* makeKernel([exposureBase, workstreamPlugin()])
          // A date names no revision: it picks the last commit before it on `to`'s line, so every commit landed after it is
          // in the window. A date-time whose text holds `:` reaches jj as a string, not as an operator.
          const byDatetime = yield* kernel.invoke(workstreamRecap, { root: scratch.root, from: '2026-12-19T00:00:00Z', to: 'main' })
          assert.strictEqual(byDatetime.from, scratch.highlight, 'the day starts after the last commit before it')
          assert.deepStrictEqual(
            byDatetime.items.map(item => [item.id, item.state, item.revisions]),
            [['aaaa0002', 'partial', [scratch.linked]]],
            'the first commit after the date is in the window',
          )
          assert.deepStrictEqual(byDatetime.unattributed, [scratch.tidy])
          // `linked` was committed at exactly 2026-12-19T10:00:00Z: a window since that instant holds it.
          const atInstant = yield* kernel.invoke(workstreamRecap, { root: scratch.root, from: '2026-12-19T10:00:00Z', to: 'main' })
          assert.strictEqual(atInstant.from, scratch.highlight, 'a commit made exactly at the date is not before it')
          assert.deepStrictEqual(
            atInstant.items.map(item => item.revisions),
            [[scratch.linked]],
            'so it is in the window',
          )
          const byDay = yield* kernel.invoke(workstreamChangelog, { root: scratch.root, from: '2026-12-19', to: 'main' })
          assert.strictEqual(byDay.from, scratch.highlight, 'the same window as the date-time')
          assert.deepStrictEqual(byDay.missing, [scratch.linked, scratch.tidy])
          const byDate = yield* kernel.invoke(workstreamRecap, { root: scratch.root, from: '2026-12-18T09:30:00Z', to: 'main' })
          const byRevision = yield* kernel.invoke(workstreamRecap, { root: scratch.root, from: 'base', to: 'main' })
          assert.strictEqual(byDate.from, scratch.base)
          assert.deepStrictEqual(byDate, byRevision, 'so the recap is the same bytes')
          const toDate = yield* kernel.invoke(workstreamRecap, { root: scratch.root, from: 'base', to: '2026-12-19T12:00:00Z' })
          assert.strictEqual(toDate.to, scratch.linked, 'a date as `to` ends the window at the last main commit before it')
          assert.deepStrictEqual(toDate.unattributed, [], '`tidy`, landed after it, is outside')
          // The side note (2026-12-17T09:00) is older than this date but on no line to `main`: the window never starts there.
          const refused = yield* kernel.invoke(workstreamRecap, { root: scratch.root, from: '2026-12-18', to: 'main' }).pipe(Effect.flip)
          assert.strictEqual(refused.message, 'no commit of main landed before 2026-12-18', 'the date is text, not revset code')
        }).pipe(Effect.provide(SqlitePlatform.node({ filename: scratch.database })))
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
    // One `git init`, five commits and ten `jj log` reads per test: a loaded machine takes more than the 10 s default.
    30_000,
  )
})
