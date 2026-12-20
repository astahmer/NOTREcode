import * as NodeServices from '@effect/platform-node/NodeServices'
import { assert, describe, it } from '@effect/vitest'
import { Effect, FileSystem, Path, Stream } from 'effect'
import { ChildProcess, ChildProcessSpawner } from 'effect/process'
import { treeGuardsIn } from '../../project-checks/src/tree-guards.ts'
import { answerFiles, readBaseRecord, type BaseRecord } from '../src/base-reds.ts'

/**
 * A red in a gate is the line's only when the base does not already fail it. main-check's record answers for the base
 * only for files nothing changed under since it ran: on 2026-12-13 two tree guards turned red on main without their own
 * source moving, the record still said green, and the gate charged main's reds to 15 lines.
 */
const guard = 'apps/cli/test/core-commands.test.ts'
const unit = 'plugins/a/test/a.test.ts'

const record = (overrides: Partial<BaseRecord> = {}): BaseRecord => ({
  position: 'ancestor',
  changed: [],
  results: new Map([
    [guard, false],
    [unit, false],
    ['plugins/b/test/b.test.ts', true],
  ]),
  inputs: new Map([
    [
      unit,
      {
        paths: ['plugins/a/test/a.test.ts', 'plugins/a/src/a.ts', 'plugins/a/test/fixtures/a.json', 'plugins/a/test/fixtures/probe.json'],
        listed: ['plugins/a/test/scenes'],
      },
    ],
    ['plugins/b/test/b.test.ts', { paths: ['plugins/b/src/b.ts'], listed: [] }],
  ]),
  treeGuards: new Set([guard]),
  ...overrides,
})

const answers = (base: BaseRecord, files: ReadonlyArray<string>) => answerFiles({ record: base, files }).map(([answer]) => answer)

describe('base reds', () => {
  it('rule 1: the position decides first: an unrelated record answers nothing, an ancestor answers for what it recorded', () => {
    assert.deepStrictEqual(answers(record({ position: 'unrelated' }), [unit, guard]), ['unknown', 'unknown'])
    assert.deepStrictEqual(answers(record({ position: 'ancestor' }), [unit]), ['green'], 'an ancestor with nothing changed since answers')
  })

  it('rule 2: an ancestor answers only when no path the file depends on moved', () => {
    assert.deepStrictEqual(answers(record({ changed: ['plugins/a/src/a.ts'] }), [unit]), ['unknown'], 'a loaded module')
    assert.deepStrictEqual(answers(record({ changed: ['plugins/a/test/fixtures/a.json'] }), [unit]), ['unknown'], 'a read')
    assert.deepStrictEqual(answers(record({ changed: ['plugins/a/test/fixtures/probe.json'] }), [unit]), ['unknown'], 'a probe')
    assert.deepStrictEqual(answers(record({ changed: ['plugins/a/test/scenes/new.json'] }), [unit]), ['unknown'], 'a listed folder')
  })

  it('rule 3: a red record answer goes stale exactly like a green one', () => {
    assert.deepStrictEqual(answers(record({ changed: ['plugins/b/src/b.ts'] }), ['plugins/b/test/b.test.ts']), ['unknown'], 'its module moved')
    assert.deepStrictEqual(answers(record({ changed: ['plugins/c/src/c.ts'] }), ['plugins/b/test/b.test.ts']), ['red'], 'nothing it depends on moved')
    assert.deepStrictEqual(answers(record({ position: 'base' }), ['plugins/b/test/b.test.ts']), ['red'], 'the record is the base')
  })

  it('rule 4: a tree guard is answered only by a record of the exact base, whatever changed', () => {
    assert.deepStrictEqual(answers(record({ changed: ['apps/cli/src/commands/new.ts'] }), [guard]), ['unknown'])
    assert.deepStrictEqual(answers(record({ changed: [] }), [guard]), ['unknown'], 'an ancestor record is not the base')
    assert.deepStrictEqual(answers(record({ position: 'base' }), [guard]), ['green'])
  })

  it("rule 4: the gated tree's own guard list is trusted exactly as little as main-check's", () => {
    const own = 'tooling/some/guard.test.ts'
    const guarded = record({ treeGuards: new Set([guard, own]), results: new Map([...record().results, [own, false]]) })
    assert.deepStrictEqual(answers(guarded, [own]), ['unknown'])
    assert.deepStrictEqual(answers(record({ treeGuards: new Set([guard, own]) }), [unit]), ['green'], 'a file in neither list is not a guard')
  })

  it('rule 5: a file with no import row or no trace is unknown, never green', () => {
    assert.deepStrictEqual(answers(record(), ['plugins/new/test/n.test.ts']), ['unknown'], 'no result row')
    assert.deepStrictEqual(answers(record({ inputs: new Map() }), [unit, 'plugins/b/test/b.test.ts']), ['unknown', 'unknown'], 'no input rows')
    assert.deepStrictEqual(answers(record({ inputs: new Map([[guard, { paths: [], listed: [] }]]) }), [unit]), ['unknown'], 'a row for that file only')
  })

  it('rule 7: a toolchain change answers unknown for every file, not only the one that moved', () => {
    for (const moved of [
      'pnpm-lock.yaml',
      'package.json',
      'pnpm-workspace.yaml',
      '.node-version',
      'tsconfig.json',
      'tsconfig.base.json',
      'tooling/audit/tsconfig.json',
      'vitest.config.ts',
    ])
      assert.deepStrictEqual(answers(record({ changed: [moved] }), [unit, 'plugins/b/test/b.test.ts']), ['unknown', 'unknown'], moved)
    assert.deepStrictEqual(answers(record({ changed: ['plugins/a/vitest.config.ts'] }), [unit]), ['unknown'], 'a nested vitest config')
  })

  it('rule 8: a record that ran part of the unit project answers only for the files it lists as checked', () => {
    const partial = record({ results: new Map([[unit, false]]) })
    assert.deepStrictEqual(answers(partial, [unit, 'plugins/c/test/c.test.ts']), ['green', 'unknown'])
  })

  it.live("rules 2 and 8: the config, global-setup and guard rows are the file's inputs, and the record only answers for its own rows", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem
      const path = yield* Path.Path
      const map = yield* fs.makeTempDirectoryScoped({ prefix: 'notrecode-base-reds-map-' })
      const write = (name: string, text: string) => fs.writeFileString(path.join(map, name), text)
      yield* write('tree-guards.txt', `${guard}\n`)
      yield* write('results.json', JSON.stringify({ complete: false, projects: { unit: { files: { [unit]: { duration: 1 } } } } }))
      yield* write(
        'dependencies.json',
        JSON.stringify({
          projects: {
            unit: {
              modules: [unit, 'plugins/a/src/a.ts', 'plugins/a/test/setup.ts', 'plugins/a/test/config.ts'],
              config: { deps: [3] },
              globalSetup: { deps: [2] },
              files: { [unit]: { deps: [0, 1] } },
            },
          },
        }),
      )
      yield* write('reads.json', JSON.stringify({ version: 1, files: { [unit]: { read: [], listed: [], probed: [] } } }))
      const own = treeGuardsIn(['tools/own-guard.test.ts'])
      const read = (changed: ReadonlyArray<string>) => readBaseRecord({ mapDir: map, position: 'ancestor', changed, treeGuards: own })
      const answer = (rec: BaseRecord, files: ReadonlyArray<string>) => answerFiles({ record: rec, files }).map(([answer]) => answer)

      assert.deepStrictEqual(answer(yield* read(['plugins/a/test/config.ts']), [unit]), ['unknown'], 'a config row')
      assert.deepStrictEqual(answer(yield* read(['plugins/a/test/setup.ts']), [unit]), ['unknown'], 'a global-setup row')
      assert.deepStrictEqual(answer(yield* read(['tools/own-guard.test.ts']), ['tools/own-guard.test.ts']), ['unknown'], "the gated tree's guard list")
      assert.deepStrictEqual(
        answer(yield* read([]), [unit, 'plugins/b/test/b.test.ts']),
        ['green', 'unknown'],
        'complete: false answers only for the rows it has',
      )
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  )

  it.live("answers land-git.sh from a real clone: the record on an ancestor, a guard red on main without its file moving, the tree's own guards", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem
      const path = yield* Path.Path
      const spawner = yield* ChildProcessSpawner.ChildProcessSpawner
      const root = yield* fs.makeTempDirectoryScoped({ prefix: 'notrecode-base-reds-' })
      const cli = path.join(import.meta.dirname, '..', 'src', 'lander-main.ts')
      const run = (command: string, args: ReadonlyArray<string>) =>
        Effect.gen(function* () {
          const handle = yield* spawner.spawn(
            ChildProcess.make(command, [...args], {
              cwd: root,
              stdin: 'ignore',
              env: { GIT_AUTHOR_NAME: 't', GIT_AUTHOR_EMAIL: 't@t', GIT_COMMITTER_NAME: 't', GIT_COMMITTER_EMAIL: 't@t' },
              extendEnv: true,
            }),
          )
          const out = yield* Stream.mkString(Stream.decodeText(handle.stdout))
          yield* handle.exitCode

          return out.trim()
        }).pipe(Effect.scoped)
      const write = (file: string, text: string) =>
        Effect.gen(function* () {
          yield* fs.makeDirectory(path.dirname(path.join(root, file)), { recursive: true })
          yield* fs.writeFileString(path.join(root, file), text)
        })
      const commit = (message: string) => Effect.andThen(run('git', ['add', '-A']), run('git', ['commit', '-qm', message]))

      yield* run('git', ['init', '-q', '-b', 'main'])
      yield* write(guard, 'guard\n')
      yield* write(unit, 'unit\n')
      yield* write('plugins/a/src/a.ts', 'export const a = 1\n')
      yield* commit('recorded main')
      const recorded = yield* run('git', ['rev-parse', 'HEAD'])
      yield* write('apps/cli/src/commands/extra.ts', 'export const extra = 1\n')
      yield* commit('a direct push the guard reads')
      yield* write('map/sha', `${recorded}\n`)
      yield* write('map/tree-guards.txt', `${guard}\n`)
      yield* write('map/results.json', JSON.stringify({ projects: { unit: { files: { [guard]: { duration: 1 }, [unit]: { duration: 1 } } } } }))
      yield* write(
        'map/dependencies.json',
        JSON.stringify({ projects: { unit: { modules: [unit, 'plugins/a/src/a.ts'], files: { [unit]: { deps: [0, 1] } } } } }),
      )
      yield* write('map/reads.json', JSON.stringify({ version: 1, files: { [unit]: { read: [], listed: [], probed: [] } } }))

      const answered = yield* run('node', [cli, 'record-answer', 'map', 'main', '.', 'gates', guard, unit])
      assert.strictEqual(answered, `unknown ${guard}\ngreen ${unit}`)
      yield* write(
        'plugins/project-checks/src/tree-guards.ts',
        `export const treeGuardsIn = (universe: ReadonlyArray<string>) => universe.filter(file => file === '${unit}')\n`,
      )
      assert.strictEqual(
        yield* run('node', [cli, 'record-answer', 'map', 'main', '.', 'gates', guard, unit]),
        `unknown ${guard}\nunknown ${unit}`,
        "the gated tree's own tree guards answer nothing",
      )
      assert.strictEqual(yield* fs.readFileString(path.join(root, 'gates', 'own-guards.txt')), `${unit}\n`)
      yield* fs.remove(path.join(root, 'plugins/project-checks'), { recursive: true })
      yield* write('map/sha', `${yield* run('git', ['rev-parse', 'HEAD'])}\n`)
      assert.strictEqual(
        yield* run('node', [cli, 'record-answer', 'map', 'main', '.', 'gates', guard]),
        `green ${guard}`,
        'a record of the base itself answers',
      )
      assert.strictEqual(
        yield* run('node', [cli, 'record-answer', 'map', recorded, '.', 'gates', guard, unit]),
        `unknown ${guard}\nunknown ${unit}`,
        'rule 1: a record on a descendant of the base answers nothing',
      )
      yield* run('git', ['checkout', '-q', '--orphan', 'aside'])
      yield* commit('an unrelated history')
      yield* write('map/sha', `${yield* run('git', ['rev-parse', 'HEAD'])}\n`)
      assert.strictEqual(
        yield* run('node', [cli, 'record-answer', 'map', 'main', '.', 'gates', guard, unit]),
        `unknown ${guard}\nunknown ${unit}`,
        'rule 1: a record on an unrelated sha answers nothing',
      )
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  )
})
