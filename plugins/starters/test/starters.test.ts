import * as NodeServices from '@effect/platform-node/NodeServices'
import { assert, describe, it } from '@effect/vitest'
import { contribute } from '@notrecode/kernel/contribution'
import { makeKernel } from '@notrecode/kernel/kernel'
import { defineOperation } from '@notrecode/kernel/operation'
import { definePlugin } from '@notrecode/kernel/plugin'
import { Effect, FileSystem, Path, Schema, type Scope } from 'effect'
import { TestClock } from 'effect/testing'
import { startersList, StartersProjectNotFound } from '../src/contracts.ts'
import { deriveStarters } from '../src/derive.ts'
import { type ProjectFacts, readFacts } from '../src/facts.ts'
import { startersPlugin } from '../src/plugin.ts'

/** The facts a Node project with a README, a test script, one open TODO and test files produces. */
const facts = (overrides: Partial<ProjectFacts> = {}): ProjectFacts => ({
  name: 'widget',
  packageManager: 'pnpm',
  readme: { path: 'README.md', title: 'Widget' },
  scripts: [
    { name: 'test', command: 'vitest run' },
    { name: 'typecheck', command: 'tsc --noEmit' },
  ],
  testScript: 'test',
  testFiles: 2,
  todos: [{ path: 'src/queue.ts', line: 41, text: 'queue drains twice on restart' }],
  unreadable: 0,
  ...overrides,
})

/** A project on disk: a README, a manifest with scripts, a lockfile, a TODO in source and one test file. */
const project = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem
  const path = yield* Path.Path
  const root = yield* fs.makeTempDirectoryScoped({ prefix: 'notrecode-starters-' })
  yield* fs.makeDirectory(path.join(root, 'src'), { recursive: true })
  yield* fs.makeDirectory(path.join(root, 'node_modules', 'left-pad'), { recursive: true })
  yield* fs.makeDirectory(path.join(root, 'dist'), { recursive: true })
  yield* fs.writeFileString(path.join(root, 'README.md'), '# Widget\n\nA widget.\n')
  yield* fs.writeFileString(path.join(root, 'package.json'), JSON.stringify({ name: 'widget', scripts: { test: 'vitest run', typecheck: 'tsc --noEmit' } }))
  yield* fs.writeFileString(path.join(root, 'pnpm-lock.yaml'), "lockfileVersion: '9.0'\n")
  yield* fs.writeFileString(path.join(root, 'src', 'queue.ts'), 'export const drain = 1\n// TODO: queue drains twice on restart\n')
  yield* fs.writeFileString(path.join(root, 'src', 'queue.test.ts'), 'test("drains", () => {})\n')
  // Code that only says the word leaves no task either: a message, or a comment about TODOs.
  yield* fs.writeFileString(path.join(root, 'src', 'hint.ts'), "export const hint = 'fill the TODO by hand.'\n// A cell marked TODO needs a person.\n")
  yield* fs.writeFileString(path.join(root, 'src', 'retry.sh'), 'run # FIXME(ana): retry once\n')
  // Prose may mention a TODO without leaving one: a note, a plan and a page come before `src` in path order.
  yield* fs.writeFileString(path.join(root, 'NOTES.md'), 'TODO: a note, not a task\n')
  yield* fs.makeDirectory(path.join(root, 'plans'), { recursive: true })
  yield* fs.writeFileString(path.join(root, 'plans', 'next.md'), '- TODO: a plan, not a task\n')
  yield* fs.makeDirectory(path.join(root, 'docs'), { recursive: true })
  yield* fs.writeFileString(path.join(root, 'docs', 'guide.mdx'), 'FIXME: a page, not a task\n')
  // A TODO under a dependency and one in generated output must never name a task.
  yield* fs.writeFileString(path.join(root, 'node_modules', 'left-pad', 'index.js'), '// TODO: never a task\n')
  yield* fs.writeFileString(path.join(root, 'dist', 'bundle.js'), '// TODO: never a task either\n')

  return { fs, path, root }
})

/** The projects list as a fixture: what this plugin reads of it, naming the given folders. */
const projectsList = defineOperation({
  id: 'projects.list',
  kind: 'query',
  exposure: ['default'],
  description: 'The folders threads run in.',
  input: Schema.Struct({ images: Schema.optionalKey(Schema.Boolean) }),
  output: Schema.Struct({ projects: Schema.Array(Schema.Struct({ path: Schema.String })) }),
})
const listing = (paths: ReadonlyArray<string>) =>
  definePlugin({
    id: 'projects-fixture',
    version: '0.0.0',
    operations: [projectsList],
    setup: Effect.succeed([contribute(projectsList).impl({ name: 'fixture', run: () => Effect.succeed({ projects: paths.map(path => ({ path })) }) })]),
  })

/** The test's real filesystem and a scoped temporary directory, through one layer per test. */
const session = <A, E>(use: Effect.Effect<A, E, FileSystem.FileSystem | Path.Path | Scope.Scope>) => use.pipe(Effect.provide(NodeServices.layer))

describe('the starter tasks of a project', () => {
  it('ranks a readiness task above a TODO, a TODO above an introduction, and answers exactly three', () => {
    const tasks = deriveStarters(facts())
    assert.deepStrictEqual(
      tasks.map(task => task.source),
      ['tests', 'todos', 'readme'],
    )
    assert.deepStrictEqual(
      tasks.map(task => task.id),
      ['run-tests', 'todo-src/queue.ts:41', 'explain-project'],
    )
    assert.match(tasks[0]?.prompt ?? '', /pnpm run test/u)
    assert.match(tasks[1]?.prompt ?? '', /src\/queue\.ts:41/u)
    assert.match(tasks[2]?.prompt ?? '', /README\.md/u)
    // Picking a task writes a prompt: it must read as a first message and fit a composer.
    for (const task of tasks) {
      assert.isAtMost(task.title.length, 80)
      assert.isAtMost(task.prompt.length, 1_200)
      assert.isAbove(task.prompt.trim().length, 0)
    }
  })

  it('fills three tasks from any project, never a duplicate and never a fourth', () => {
    const bare = deriveStarters(facts({ readme: null, scripts: [], testScript: null, testFiles: 0, todos: [] }))
    assert.strictEqual(bare.length, 3)
    assert.deepStrictEqual(
      bare.map(task => task.source),
      ['project', 'project', 'project'],
    )
    assert.strictEqual(new Set(bare.map(task => task.id)).size, 3)

    // Tests and a verify script but no README or TODO: the tests lead, then the script, then a project-wide task.
    const scripted = deriveStarters(facts({ readme: null, todos: [] }))
    assert.deepStrictEqual(
      scripted.map(task => task.source),
      ['tests', 'scripts', 'project'],
    )
    assert.match(scripted[1]?.prompt ?? '', /pnpm run typecheck/u)

    // A project with test files but no test script still gets a task about its tests.
    const unscripted = deriveStarters(facts({ readme: null, scripts: [], testScript: null, todos: [] }))
    assert.deepStrictEqual(
      unscripted.map(task => task.id),
      ['add-a-test', 'map-the-project', 'fix-one-bug'],
    )
  })

  it.live('reads the project within its bounds: the lockfile names the package manager, dependencies and output never name a task', () =>
    session(
      Effect.gen(function* () {
        const fixture = yield* project
        const read = yield* readFacts({ fs: fixture.fs, path: fixture.path, root: fixture.root })
        assert.strictEqual(read.name, 'widget')
        assert.strictEqual(read.packageManager, 'pnpm')
        assert.deepStrictEqual(read.readme, { path: 'README.md', title: 'Widget' })
        assert.strictEqual(read.testScript, 'test')
        assert.strictEqual(read.testFiles, 1)
        assert.deepStrictEqual(read.todos, [
          { path: 'src/queue.ts', line: 2, text: 'queue drains twice on restart' },
          { path: 'src/retry.sh', line: 1, text: 'retry once' },
        ])
        assert.strictEqual(read.unreadable, 0)
        // The whole derivation over the real project: the same three rows the empty page draws.
        assert.deepStrictEqual(
          deriveStarters(read).map(task => task.id),
          ['run-tests', 'todo-src/queue.ts:2', 'explain-project'],
        )
      }),
    ),
  )

  it.effect('keeps a project’s tasks for ten minutes, one read for pages that ask at once, and never keeps a failed read', () =>
    session(
      Effect.gen(function* () {
        const { fs, path, root } = yield* project
        let reads = 0
        const counting = FileSystem.FileSystem.of({
          ...fs,
          readDirectory: (folder, options) => {
            if (folder === root) reads += 1
            return fs.readDirectory(folder, options)
          },
        })
        const late = path.join(root, 'late')
        const kernel = yield* makeKernel([startersPlugin({ project: Effect.succeed(root) }), listing([late])]).pipe(
          Effect.provideService(FileSystem.FileSystem, counting),
        )
        const ids = Effect.map(kernel.invoke(startersList, {}), answer => answer.tasks.map(task => task.id))
        yield* Effect.all([ids, ids, ids], { concurrency: 'unbounded' })
        assert.strictEqual(reads, 1, 'three pages at once share one read')

        yield* fs.writeFileString(path.join(root, 'src', 'queue.ts'), 'export const drain = 1\n')
        yield* fs.writeFileString(path.join(root, 'src', 'retry.sh'), 'run\n')
        yield* TestClock.adjust('9 minutes')
        assert.include(yield* ids, 'todo-src/queue.ts:2')
        assert.strictEqual(reads, 1, 'the next new thread reads no file')
        yield* TestClock.adjust('2 minutes')
        assert.notInclude(yield* ids, 'todo-src/queue.ts:2')
        assert.strictEqual(reads, 2)

        assert.instanceOf(yield* Effect.flip(kernel.invoke(startersList, { project: late })), StartersProjectNotFound)
        yield* fs.makeDirectory(late)
        assert.lengthOf((yield* kernel.invoke(startersList, { project: late })).tasks, 3)
      }),
    ),
  )

  it.live('takes the text of a TODO out of its comment, also on a line with a very long run of spaces', () =>
    session(
      Effect.gen(function* () {
        const { fs, path, root } = yield* project
        yield* fs.writeFileString(path.join(root, 'src', 'queue.ts'), `/* TODO: close it   */\n// TODO: a${' '.repeat(100_000)}b\n`)
        const read = yield* readFacts({ fs, path, root })
        assert.strictEqual(read.todos[0]?.text, 'close it')
        assert.strictEqual(read.todos[1]?.text.length, 100_002)
      }),
    ),
  )

  it.live('does not derive tasks from symlinks outside the project', () =>
    session(
      Effect.gen(function* () {
        const fixture = yield* project
        const outside = yield* fixture.fs.makeTempDirectoryScoped({ prefix: 'starters-outside-' })
        yield* fixture.fs.writeFileString(fixture.path.join(outside, 'secret.ts'), '// TODO: outside secret\n')
        yield* fixture.fs.symlink(outside, fixture.path.join(fixture.root, 'external'))
        const read = yield* readFacts({ fs: fixture.fs, path: fixture.path, root: fixture.root })
        assert.isFalse(read.todos.some(todo => todo.text.includes('outside secret')))
      }),
    ),
  )

  it.live('refuses a project that is not a directory instead of answering an empty list', () =>
    session(
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem
        const path = yield* Path.Path
        const root = yield* fs.makeTempDirectoryScoped({ prefix: 'notrecode-starters-missing-' })
        const failure = yield* Effect.result(readFacts({ fs, path, root: path.join(root, 'gone') }))
        assert.strictEqual(failure._tag, 'Failure')
        if (failure._tag === 'Failure') {
          assert.instanceOf(failure.failure, StartersProjectNotFound)
          assert.include(failure.failure.hint, '--project')
        }
      }),
    ),
  )

  it.live('answers three tasks for the installation project, and nothing without one', () =>
    session(
      Effect.gen(function* () {
        const fixture = yield* project
        const kernel = yield* makeKernel([startersPlugin({ project: Effect.succeed(fixture.root) })])
        const answer = yield* kernel.invoke(startersList, {})
        assert.strictEqual(answer.project, fixture.root)
        assert.deepStrictEqual(
          answer.tasks.map(task => task.source),
          ['tests', 'todos', 'readme'],
        )

        const projectless = yield* makeKernel([startersPlugin({ project: Effect.succeed(null) })])
        assert.deepStrictEqual(yield* projectless.invoke(startersList, {}), { project: null, tasks: [], unreadable: 0 })
      }),
    ),
  )

  it.live('reads a project the server lists, and refuses a folder it does not', () =>
    session(
      Effect.gen(function* () {
        const fixture = yield* project
        const elsewhere = yield* project
        const kernel = yield* makeKernel([startersPlugin({ project: Effect.succeed(null) }), listing([fixture.root])])
        const answer = yield* kernel.invoke(startersList, { project: fixture.root })
        assert.strictEqual(answer.project, fixture.root)
        assert.lengthOf(answer.tasks, 3)

        const refused = yield* Effect.flip(kernel.invoke(startersList, { project: elsewhere.root }))
        assert.instanceOf(refused, StartersProjectNotFound)
        assert.include(refused.hint, 'notre projects add')
        // With no list to ask, no folder is known: the read never falls back to the path it was given.
        const listless = yield* makeKernel([startersPlugin({ project: Effect.succeed(null) })])
        assert.instanceOf(yield* Effect.flip(listless.invoke(startersList, { project: fixture.root })), StartersProjectNotFound)
      }),
    ),
  )

  it.live('reads the installation project before any thread ran in it, also named through a link', () =>
    session(
      Effect.gen(function* () {
        const { fs, path, root } = yield* project
        const link = path.join(yield* fs.makeTempDirectoryScoped({ prefix: 'notrecode-starters-link-' }), 'widget')
        yield* fs.symlink(root, link)
        const elsewhere = yield* project
        // The list is empty on a new installation: a project enters it with its first thread.
        const kernel = yield* makeKernel([startersPlugin({ project: Effect.succeed(root) }), listing([])])
        for (const named of [root, link]) {
          const answer = yield* kernel.invoke(startersList, { project: named })
          assert.strictEqual(answer.project, root)
          assert.lengthOf(answer.tasks, 3)
        }
        assert.instanceOf(yield* Effect.flip(kernel.invoke(startersList, { project: elsewhere.root })), StartersProjectNotFound)
      }),
    ),
  )
})
