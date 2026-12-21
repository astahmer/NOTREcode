import * as NodeServices from '@effect/platform-node/NodeServices'
import { assert, describe, it } from '@effect/vitest'
import { Effect, FileSystem, Path, Stream, type PlatformError } from 'effect'
import { ChildProcess, ChildProcessSpawner } from 'effect/process'

/**
 * `fold.ts` on a real scratch jj repository: a line whose earlier fold attempt left its revisions hidden behind visible
 * copies must still fold every revision, and a revision that cannot be taken must leave the fold tip untouched and be
 * recorded as partial with its change id named and the tip recorded.
 */
const timeout = 120_000

const exec = (input: { readonly command: string; readonly args: ReadonlyArray<string>; readonly cwd: string; readonly env: Record<string, string> }) =>
  Effect.scoped(
    Effect.gen(function* () {
      const spawner = yield* ChildProcessSpawner.ChildProcessSpawner
      const handle = yield* spawner.spawn(ChildProcess.make(input.command, [...input.args], { cwd: input.cwd, env: input.env, extendEnv: true }))
      const [exitCode, stdout, stderr] = yield* Effect.all(
        [handle.exitCode, Stream.mkString(Stream.decodeText(handle.stdout)), Stream.mkString(Stream.decodeText(handle.stderr))],
        { concurrency: 'unbounded' },
      )

      return { exitCode: Number(exitCode), stdout: stdout.trim(), stderr: stderr.trim() }
    }),
  )

const run = (input: Parameters<typeof exec>[0], label: string) =>
  Effect.flatMap(exec(input), result =>
    result.exitCode === 0 ? Effect.succeed(result.stdout) : Effect.die(new Error(`${label} exited ${result.exitCode}: ${result.stdout} ${result.stderr}`)),
  )

interface Scratch {
  readonly root: string
  readonly repo: string
  readonly base: string
  readonly env: Record<string, string>
  readonly jj: (...args: ReadonlyArray<string>) => Effect.Effect<string, PlatformError.PlatformError, ChildProcessSpawner.ChildProcessSpawner>
}

const scratch = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem
  const path = yield* Path.Path
  const root = yield* fs.makeTempDirectoryScoped({ prefix: 'notrecode-fold-' })
  const repo = path.join(root, 'repo')
  const configFile = path.join(root, 'jj.toml')
  yield* fs.writeFileString(configFile, '[user]\nname = "Fold Test"\nemail = "fold@example.invalid"\n')
  const env = { JJ_CONFIG: configFile }
  yield* run({ command: 'git', args: ['init', '-q', repo], cwd: root, env }, 'git init')
  yield* run({ command: 'git', args: ['-C', repo, 'config', 'user.name', 'Fold Test'], cwd: root, env }, 'git config name')
  yield* run({ command: 'git', args: ['-C', repo, 'config', 'user.email', 'fold@example.invalid'], cwd: root, env }, 'git config email')
  yield* fs.writeFileString(path.join(repo, 'base.txt'), 'base\n')
  yield* run({ command: 'git', args: ['-C', repo, 'add', 'base.txt'], cwd: root, env }, 'git add')
  yield* run({ command: 'git', args: ['-C', repo, 'commit', '-qm', 'base'], cwd: root, env }, 'git commit')
  yield* run({ command: 'jj', args: ['--no-pager', '--color', 'never', 'git', 'init', '--colocate', repo], cwd: root, env }, 'jj git init')
  const jj = (...args: ReadonlyArray<string>) =>
    Effect.map(run({ command: 'jj', args: ['--no-pager', '--color', 'never', '-R', repo, ...args], cwd: repo, env }, `jj ${args.join(' ')}`), out => out.trim())
  const base = yield* jj('log', '-r', '@', '--no-graph', '-T', 'commit_id')

  return { root, repo, base, env, jj } satisfies Scratch
})

const writeFiles = (repo: string, files: ReadonlyArray<readonly [string, string]>) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem
    const path = yield* Path.Path
    for (const [name, content] of files) yield* fs.writeFileString(path.join(repo, name), content)
  })

const foldScript = Effect.gen(function* () {
  const path = yield* Path.Path

  return path.resolve(yield* path.fromFileUrl(new URL('../../..', import.meta.url)), 'tooling/land-line/fold.ts')
})

const fold = (input: {
  readonly scratch: Scratch
  readonly base: string
  readonly rows: ReadonlyArray<{ readonly seq: string; readonly bookmark: string; readonly tip: string }>
}) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem
    const path = yield* Path.Path
    const script = yield* foldScript
    const linesFile = path.join(input.scratch.root, 'lines.tsv')
    const outFile = path.join(input.scratch.root, 'fold.tsv')
    yield* fs.writeFileString(linesFile, `${input.rows.map(row => `${row.seq}\t${row.bookmark}\t${row.tip}`).join('\n')}\n`)
    const result = yield* exec({
      command: process.execPath,
      args: [script, '--repo', input.scratch.repo, '--lines', linesFile, '--base', input.base, '--out', outFile],
      cwd: input.scratch.root,
      env: input.scratch.env,
    })
    assert.strictEqual(result.exitCode, 0, `${result.stdout} ${result.stderr}`)
    const text = yield* fs.readFileString(outFile)

    return text
      .split('\n')
      .filter(line => line !== '')
      .map(line => line.split('\t'))
  })

const fields = (row: ReadonlyArray<string>) => {
  const map = new Map<string, string>()
  for (const cell of row.slice(3)) {
    const index = cell.indexOf('=')
    if (index > 0) map.set(cell.slice(0, index), cell.slice(index + 1))
  }
  return map
}

const changeIdsAt = (scratch: Scratch, rev: string) =>
  Effect.map(scratch.jj('log', '-r', `::${rev}`, '--no-graph', '-T', 'change_id ++ "\\n"'), out => out.split('\n').filter(line => line !== ''))

describe('fold.ts', () => {
  it.effect(
    'folds every revision of a line whose earlier fold attempt left the originals hidden',
    () =>
      Effect.scoped(
        Effect.gen(function* () {
          const repo = yield* scratch
          const ids: Array<string> = []
          for (const name of ['a', 'b', 'c']) {
            yield* repo.jj('new', '-m', `feat: ${name}`)
            yield* writeFiles(repo.repo, [[`${name}.txt`, `${name}\n`]])
            ids.push(yield* repo.jj('log', '-r', '@', '--no-graph', '-T', 'commit_id'))
          }
          const [idA, idB, idC] = ids
          assert.ok(idA !== undefined && idB !== undefined && idC !== undefined)
          // An earlier fold attempt rebased the line onto another base: its visible copies now hide the originals.
          yield* repo.jj('new', repo.base)
          yield* writeFiles(repo.repo, [['old.txt', 'old\n']])
          yield* repo.jj('describe', '-m', 'chore: old fold base')
          const oldBase = yield* repo.jj('log', '-r', '@', '--no-graph', '-T', 'commit_id')
          yield* repo.jj('rebase', '-r', [idC, idB, idA].join('|'), '-o', oldBase, '--skip-emptied')
          // Today's fold base.
          yield* repo.jj('new', repo.base)
          yield* writeFiles(repo.repo, [['today.txt', 'today\n']])
          yield* repo.jj('describe', '-m', 'chore: todays base')
          const today = yield* repo.jj('log', '-r', '@', '--no-graph', '-T', 'commit_id')

          const rows = yield* fold({ scratch: repo, base: today, rows: [{ seq: '1', bookmark: 'line', tip: idC }] })
          assert.strictEqual(rows.length, 1)
          const row = rows[0] ?? []
          assert.strictEqual(row[2], 'folded', row.join('\t'))
          const tip = fields(row).get('tip')
          assert.ok(tip !== undefined && /^[0-9a-f]{40,}$/u.test(tip), row.join('\t'))
          const changes = yield* changeIdsAt(repo, tip)
          const expected = yield* Effect.forEach(ids, id => Effect.map(repo.jj('log', '-r', id, '--no-graph', '-T', 'change_id'), out => out.trim()))
          for (const change of expected) assert.ok(changes.includes(change), `${change} missing from ${tip}`)
          const files = yield* repo.jj('diff', '--name-only', '--from', today, '--to', tip)
          assert.deepStrictEqual(files.split('\n').sort(), ['a.txt', 'b.txt', 'c.txt'])
        }),
      ).pipe(Effect.provide(NodeServices.layer)),
    timeout,
  )

  it.effect(
    'records a line partial with its missing change id and leaves the fold tip untouched',
    () =>
      Effect.scoped(
        Effect.gen(function* () {
          const repo = yield* scratch
          const ids: Array<string> = []
          for (const name of ['a', 'b']) {
            yield* repo.jj('new', '-m', `feat: ${name}`)
            yield* writeFiles(repo.repo, [[`${name}.txt`, `${name}\n`]])
            ids.push(yield* repo.jj('log', '-r', '@', '--no-graph', '-T', 'commit_id'))
          }
          const idB = ids[1]
          assert.ok(idB !== undefined)
          const missingChange = yield* repo.jj('log', '-r', idB, '--no-graph', '-T', 'change_id')
          // Revision b is gone from jj's visible graph and has no visible replacement.
          yield* repo.jj('abandon', idB)
          yield* repo.jj('new', repo.base)
          yield* writeFiles(repo.repo, [['today.txt', 'today\n']])
          yield* repo.jj('describe', '-m', 'chore: todays base')
          const base = yield* repo.jj('log', '-r', '@', '--no-graph', '-T', 'commit_id')

          const rows = yield* fold({ scratch: repo, base, rows: [{ seq: '2', bookmark: 'line', tip: idB }] })
          assert.strictEqual(rows.length, 1)
          const row = rows[0] ?? []
          assert.strictEqual(row[2], 'partial', row.join('\t'))
          assert.strictEqual(fields(row).get('tip'), base, row.join('\t'))
          assert.ok(fields(row).get('missing')?.includes(missingChange.trim()), row.join('\t'))
          const children = yield* repo.jj('log', '-r', `${base}:: ~ ${base}`, '--no-graph', '-T', 'commit_id')
          assert.strictEqual(children, '', `the fold tip must not carry a partial line: ${children}`)
        }),
      ).pipe(Effect.provide(NodeServices.layer)),
    timeout,
  )

  it.effect(
    'folds a line whose change id has divergent visible copies',
    () =>
      Effect.scoped(
        Effect.gen(function* () {
          const repo = yield* scratch
          yield* repo.jj('new', repo.base)
          yield* writeFiles(repo.repo, [['old.txt', 'old\n']])
          yield* repo.jj('describe', '-m', 'chore: old base')
          const oldBase = yield* repo.jj('log', '-r', '@', '--no-graph', '-T', 'commit_id')
          yield* repo.jj('new', repo.base)
          yield* writeFiles(repo.repo, [['other.txt', 'other\n']])
          yield* repo.jj('describe', '-m', 'chore: other base')
          const otherBase = yield* repo.jj('log', '-r', '@', '--no-graph', '-T', 'commit_id')
          yield* repo.jj('new', repo.base)
          yield* writeFiles(repo.repo, [['today.txt', 'today\n']])
          yield* repo.jj('describe', '-m', 'chore: todays base')
          const today = yield* repo.jj('log', '-r', '@', '--no-graph', '-T', 'commit_id')
          yield* repo.jj('new', repo.base)
          yield* repo.jj('describe', '-m', 'feat: a')
          yield* writeFiles(repo.repo, [['a.txt', 'a\n']])
          const idA = yield* repo.jj('log', '-r', '@', '--no-graph', '-T', 'commit_id')
          const change = yield* repo.jj('log', '-r', idA, '--no-graph', '-T', 'change_id')
          const op = yield* repo.jj('op', 'log', '-n1', '--no-graph', '-T', 'id.short(40)')
          yield* repo.jj('rebase', '-r', idA, '-o', otherBase)
          yield* writeFiles(repo.repo, [['b.txt', 'b\n']])
          const rewritten = yield* repo.jj('log', '-r', '@', '--no-graph', '-T', 'commit_id')
          assert.notStrictEqual(rewritten, idA)
          yield* repo.jj('--at-op=' + op, '--ignore-working-copy', 'rebase', '-r', idA, '-o', oldBase)
          const copies = (yield* repo.jj('log', '-r', `change_id(${change})`, '--no-graph', '-T', 'commit_id ++ "\\n"')).split('\n').filter(line => line !== '')
          assert.strictEqual(copies.length, 2, `setup: expected two visible copies, got ${copies.join(',')}`)

          const rows = yield* fold({ scratch: repo, base: today, rows: [{ seq: '3', bookmark: 'line', tip: idA }] })
          assert.strictEqual(rows.length, 1)
          const row = rows[0] ?? []
          assert.strictEqual(row[2], 'folded', row.join('\t'))
          const tip = fields(row).get('tip')
          assert.ok(tip !== undefined && /^[0-9a-f]{40,}$/u.test(tip), row.join('\t'))
          const changes = yield* changeIdsAt(repo, tip)
          assert.ok(changes.includes(change.trim()), `${change.trim()} missing from ${tip}`)
          const files = (yield* repo.jj('diff', '--name-only', '--from', today, '--to', tip)).split('\n')
          assert.ok(files.includes('a.txt'), files.join(','))
        }),
      ).pipe(Effect.provide(NodeServices.layer)),
    timeout,
  )
})
