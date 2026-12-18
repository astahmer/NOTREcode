import * as NodeServices from '@effect/platform-node/NodeServices'
import { captureProcess } from '@notrecode/kernel/bounded-output'
import { assert, describe, it } from '@effect/vitest'
import { Effect, FileSystem, Path } from 'effect'
import { ChildProcessSpawner } from 'effect/process'
import type { LandingHistoryRow } from '../src/contracts.ts'
import { landedElsewhere } from '../src/landed-elsewhere.ts'

const row = (bookmark: string, verdict: LandingHistoryRow['verdict']): LandingHistoryRow => ({
  n: null,
  at: '2026-12-17 12:00:00',
  bookmark,
  verdict,
  lane: null,
  lander: null,
  gateSeconds: null,
  gateText: null,
  gate: null,
  sha: null,
  firstRed: null,
  reds: [],
  by: null,
  detail: '',
})

/** main@origin holds `one` and `two`; each line forks from base and is pushed under its own origin ref. */
const scratch = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem
  const path = yield* Path.Path
  const directory = yield* fs.makeTempDirectoryScoped({ prefix: 'notrecode-landed-elsewhere-' })
  const repo = path.join(directory, 'repo')
  const config = path.join(directory, 'jj-config.toml')
  yield* fs.writeFileString(config, '')
  const env = { JJ_CONFIG: config, JJ_USER: 'Scratch', JJ_EMAIL: 'scratch@example.invalid' }
  const run = Effect.fn('scratch repo run')(function* (command: string, args: ReadonlyArray<string>, cwd = repo) {
    const ran = yield* captureProcess({ command, args, cwd, env, timeout: '30 seconds', maxBytes: 64 * 1024 })
    if (ran.exitCode !== 0) return yield* Effect.die(new Error(`${command} ${args.join(' ')}: ${ran.stderr}`))

    return ran.stdout.trim()
  })
  const commitFile = Effect.fn('scratch repo commit')(function* (file: string, text: string, message: string) {
    yield* fs.writeFileString(path.join(repo, file), text)
    yield* run('jj', ['commit', '-m', message])

    return yield* run('jj', ['log', '-r', '@-', '--no-graph', '-T', 'commit_id'])
  })
  yield* run('jj', ['git', 'init', 'repo'], directory)
  const base = yield* commitFile('a.txt', 'base\n', 'base')
  yield* commitFile('one.txt', 'one\n', 'feat: one')
  const main = yield* commitFile('two.txt', 'two as landed\n', 'feat: two')
  const line = Effect.fn('scratch line')(function* (file: string, text: string, message: string) {
    yield* run('jj', ['new', base])

    return yield* commitFile(file, text, message)
  })
  const samePatch = yield* line('one.txt', 'one\n', 'feat: one, as first queued')
  const sameTitle = yield* line('two.txt', 'two before the fix\n', 'feat: two')
  const open = yield* line('three.txt', 'three\n', 'feat: three')
  const gitDir = yield* run('jj', ['git', 'root'])
  const refs = [
    ['main', main],
    ['l-same-patch', samePatch],
    ['l-same-title', sameTitle],
    ['l-open', open],
    ['l-pushed', samePatch],
  ] as const
  yield* Effect.forEach(refs, ([name, commit]) => run('git', ['--git-dir', gitDir, 'update-ref', `refs/remotes/origin/${name}`, commit]))

  return repo
})

describe('landed elsewhere', () => {
  it.live(
    'a refused line is on main by patch-id or by its titles; a new commit, a missing ref and a settled line are not',
    () =>
      Effect.gen(function* () {
        const spawner = yield* ChildProcessSpawner.ChildProcessSpawner
        const repo = yield* scratch
        const rows = [
          row('l-same-patch', 'refused'),
          row('l-same-title', 'host-failed'),
          row('l-open', 'refused'),
          row('l-never-pushed', 'refused'),
          row('l-pushed', 'pushed'),
          row('l-pushed', 'refused'),
        ]
        const landed = yield* landedElsewhere({ spawner, repo, rows })
        assert.deepStrictEqual([...landed].toSorted(), ['l-same-patch', 'l-same-title'])
        assert.deepStrictEqual(yield* landedElsewhere({ spawner, repo: '/', rows }), [])
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
    30_000,
  )
})
