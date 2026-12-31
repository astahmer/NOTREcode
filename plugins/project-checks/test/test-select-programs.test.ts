import * as NodeServices from '@effect/platform-node/NodeServices'
import { assert, describe, it } from '@effect/vitest'
import { Effect, Option, Record } from 'effect'
import { TestSelectCore } from '../src/test-select.ts'

/**
 * A changed shell or Python file selects the unit files that run it in a child process, which no import and no read
 * trace names (2026-12-23: an edit of `land-git.sh` left out the tests that start it through a stub, and one of
 * another script the test whose module names the script and hands it to another module to spawn).
 */

const root = '/checkout'

const spawner = `import { ChildProcess } from 'effect/process'\nexport const start = (argv) => ChildProcess.make(argv[0], argv.slice(1))\n`

const sources = {
  'queue/land.sh': `#!/bin/bash\nfinish() { exit 124; }\n`,
  'queue/test/stub.sh': `#!/bin/bash\n. "$(cd "$(dirname "$0")/.." && pwd)/land.sh"\n`,
  'queue/test/outer.sh': `#!/bin/bash\nHERE=$(cd "$(dirname "$0")" && pwd)\nbash "$HERE/stub.sh"\n`,
  'queue/test/note.sh': `#!/bin/bash\n# the lander is land.sh\necho note\n`,
  'queue/tool.py': `import json, helper as h\nfrom .shared.names import label\n`,
  'queue/helper.py': `value = 1\n`,
  'queue/shared/names.py': `label = 'a'\n`,
  'queue/clock.ts': `export const script = \`\${import.meta.dirname}/land.sh\`\n`,
  'queue/runner.ts': spawner,
  // Starts the stub, which sources the changed program.
  'queue/test/stub.test.ts': `import { start } from '../runner.ts'\nstart(['bash', new URL('./stub.sh', import.meta.url).pathname])\n`,
  // One program further away.
  'queue/test/outer.test.ts': `import { start } from '../runner.ts'\nstart(['bash', new URL('./outer.sh', import.meta.url).pathname])\n`,
  // One module names the program, another one starts it.
  'queue/test/clock.test.ts': `import { script } from '../clock.ts'\nimport { start } from '../runner.ts'\nstart(['bash', script])\n`,
  // Names the program and starts nothing: the trace answers for its reads.
  'queue/test/named.test.ts': `import { script } from '../clock.ts'\nexport const name = script\n`,
  // Starts a program that mentions the changed one in a comment.
  'queue/test/note.test.ts': `import { start } from '../runner.ts'\nstart(['bash', new URL('./note.sh', import.meta.url).pathname])\n`,
  // Starts a Python program, which imports two others by module name.
  'queue/test/python.test.ts': `import { start } from '../runner.ts'\nstart(['python3', new URL('../tool.py', import.meta.url).pathname])\n`,
  // Reads every program in process, as the tree rules do, so the trace does name a reader of each.
  'queue/test/tree.test.ts': `export const folder = process.cwd()\n`,
  // Hands the program's own path to a helper, which finds the checkout and starts it.
  'queue/parts.ts': `import { ChildProcess } from 'effect/process'\nexport const stubIn = (name) => ChildProcess.make('bash', [new URL(name, import.meta.url).pathname])\n`,
  'queue/test/handed.test.ts': `import { stubIn } from '../parts.ts'\nstubIn('./test/note.sh')\n`,
  // Four ways to name one `main.ts`: by its path, by its folder as an argument, beside it, and at the end of a command line.
  'queue/pick/main.ts': `export const picked = 1\n`,
  'queue/test/pathed.test.ts': `import { ChildProcess } from 'effect/process'\nChildProcess.make('node', ['queue/pick/main.ts', process.cwd()])\n`,
  'queue/test/joined.test.ts': `import { ChildProcess } from 'effect/process'\nChildProcess.make('node', [join(import.meta.dirname, '..', 'pick', 'main.ts')])\n`,
  'queue/pick/test/beside.test.ts': `import { ChildProcess } from 'effect/process'\nChildProcess.make('node', [new URL('../main.ts', import.meta.url).pathname])\n`,
  'queue/test/escaped.test.ts': `import { ChildProcess } from 'effect/process'\nChildProcess.make('sh', ['-c', 'cd "\\$0"/pick/\\nmain.ts', process.cwd()])\n`,
  // Starts another folder's `main.ts`, and a program whose name only ends like it.
  'queue/test/elsewhere.test.ts': `import { ChildProcess } from 'effect/process'\nChildProcess.make('node', ['queue/serve/main.ts', process.cwd()])\n`,
  'queue/test/longer.test.ts': `import { ChildProcess } from 'effect/process'\nChildProcess.make('node', ['queue/pick/agent-main.ts', process.cwd()])\n`,
  // A program in a folder many packages have: named with its package, from inside the package, and one of another package.
  'queue/app/src/main.ts': `export const app = 1\n`,
  'queue/app/build.ts': `import { ChildProcess } from 'effect/process'\nexport const built = ChildProcess.make('node', [join(import.meta.dirname, 'src/main.ts')])\n`,
  'queue/test/packaged.test.ts': `import { ChildProcess } from 'effect/process'\nChildProcess.make('node', [join(process.cwd(), 'queue', 'app', 'src', 'main.ts')])\n`,
  'queue/test/built.test.ts': `import { built } from '../app/build.ts'\nexport const child = built\n`,
  'queue/test/neighbour.test.ts': `import { ChildProcess } from 'effect/process'\nChildProcess.make('node', ['queue/docs/src/main.ts', process.cwd()])\n`,
  // Tells a person to run the program, and starts another one; the second also runs what stands beside its hint.
  'queue/told.ts': `import { ChildProcess } from 'effect/process'\nexport const told = { hint: 'Run \`node queue/app/src/main.ts\`.', child: ChildProcess.make('true', [import.meta.dirname]) }\n`,
  'queue/test/told.test.ts': `import { told } from '../told.ts'\nexport const { hint } = told\n`,
  'queue/test/both.test.ts': `import { ChildProcess } from 'effect/process'\nexport const both = { hint: \`Run \${process.cwd()} again.\`, child: ChildProcess.make('node', ['queue/app/src/main.ts']) }\n`,
  // Says so in a sentence outside a `hint` field: a constant, and an argument between whose text a value stands.
  'queue/said.ts': `import { ChildProcess } from 'effect/process'\nconst rerun = 'Run node queue/app/src/main.ts once more.'\nexport const said = (name) => [ChildProcess.make('true', [import.meta.dirname]), fail(rerun, \`Name \${name} in queue/app/src/main.ts.\`)]\n`,
  'queue/test/said.test.ts': `import { said } from '../said.ts'\nsaid('x')\n`,
  // Says the program's name in a title, from a folder it is nowhere near, and starts something else.
  'lane/test/titled.test.ts': `import { start } from '../../queue/runner.ts'\nit('answers land.sh', () => start(['true', import.meta.dirname]))\n`,
  // Starts something else.
  'queue/test/other.test.ts': `import { start } from '../runner.ts'\nstart(['true', import.meta.dirname])\n`,
}

const loaded = {
  'queue/test/stub.test.ts': ['queue/runner.ts'],
  'queue/test/outer.test.ts': ['queue/runner.ts'],
  'queue/test/clock.test.ts': ['queue/clock.ts', 'queue/runner.ts'],
  'queue/test/named.test.ts': ['queue/clock.ts'],
  'queue/test/note.test.ts': ['queue/runner.ts'],
  'queue/test/python.test.ts': ['queue/runner.ts'],
  'queue/test/handed.test.ts': ['queue/parts.ts'],
  'queue/test/other.test.ts': ['queue/runner.ts'],
  'lane/test/titled.test.ts': ['queue/runner.ts'],
  'queue/test/tree.test.ts': [],
  'queue/test/pathed.test.ts': [],
  'queue/test/joined.test.ts': [],
  'queue/pick/test/beside.test.ts': [],
  'queue/test/escaped.test.ts': [],
  'queue/test/elsewhere.test.ts': [],
  'queue/test/longer.test.ts': [],
  'queue/test/packaged.test.ts': [],
  'queue/test/built.test.ts': ['queue/app/build.ts'],
  'queue/test/neighbour.test.ts': [],
  'queue/test/told.test.ts': ['queue/told.ts'],
  'queue/test/both.test.ts': [],
  'queue/test/said.test.ts': ['queue/said.ts'],
}

const texts = new Map(Object.entries(sources))
const entries = new Set(['queue/pick/main.ts', 'queue/app/src/main.ts'])
const read = Object.keys(sources).filter(file => !file.endsWith('.ts') || entries.has(file))

// No test loads the program itself, as no record in the real tree names one that only a child process runs.
const modules = Object.keys(sources).filter(file => file.endsWith('.ts') && !entries.has(file))
const record = JSON.stringify({
  projects: {
    unit: {
      modules,
      files: Record.map(loaded, (deps, file) => ({ deps: [file, ...deps].map(dep => modules.indexOf(dep)) })),
    },
  },
})

const trace = JSON.stringify({
  version: 1,
  files: Object.fromEntries(Object.keys(loaded).map(file => [file, { read: file.endsWith('tree.test.ts') ? read : [], listed: [], probed: [] }])),
})

const answered = Effect.fnUntraced(function* (path: string) {
  const answer = yield* TestSelectCore.answer({
    root,
    changes: [{ status: 'M', path }],
    records: yield* TestSelectCore.foldRecords({ cwd: root, texts: [record] }),
    traces: TestSelectCore.foldTraces({ merged: Option.some(trace), files: [] }),
    universe: Effect.succeed(Object.keys(loaded)),
    text: file => Effect.succeed(texts.get(file.slice(root.length + 1)) ?? ''),
    after: () => Effect.succeed(Option.some('exit 125\n')),
    before: () => Effect.succeed(Option.some('exit 124\n')),
  })
  assert.strictEqual(answer._tag, 'Selected')

  return answer._tag === 'Selected' ? answer : undefined
}, Effect.provide(NodeServices.layer))

const short = (file: string) => file.slice(file.lastIndexOf('/') + 1, -'.test.ts'.length)

const selected = (path: string) => Effect.map(answered(path), answer => (answer?.files ?? []).map(short))

/** The files the answer says run the program, beside whatever else selected them. */
const running = (path: string) =>
  Effect.map(answered(path), answer => (answer?.files ?? []).filter(file => answer?.why?.[file]?.includes(`runs ${path}`) === true).map(short))

describe('the unit files a changed program reaches', () => {
  it.effect('follows the programs that name it, and a module that names it for another one to start', () =>
    Effect.gen(function* () {
      assert.deepStrictEqual(yield* selected('queue/land.sh'), ['titled', 'clock', 'outer', 'stub', 'tree'])
    }),
  )

  it.effect('follows a Python program to the modules it imports by name', () =>
    Effect.gen(function* () {
      assert.deepStrictEqual(yield* selected('queue/helper.py'), ['python', 'tree'])
      assert.deepStrictEqual(yield* selected('queue/shared/names.py'), ['python', 'tree'])
    }),
  )

  it.effect('follows a path a test names relative to itself and hands to a helper', () =>
    Effect.gen(function* () {
      assert.deepStrictEqual(yield* selected('queue/test/note.sh'), ['handed', 'note', 'tree'])
    }),
  )

  // 2026-12-25: landing 3895 changed `land-git.sh` and left 22 tests out that stood behind it as readers of a name. 18 of
  // them start the script or a stub that sources it.
  it.effect('says which tests run it: those that name it or the program that names it, by a path that leads there', () =>
    Effect.gen(function* () {
      assert.deepStrictEqual(
        yield* running('queue/land.sh'),
        ['stub'],
        '`outer` is a program further, `clock` leaves the name to a module, `titled` only says it',
      )
      assert.deepStrictEqual(yield* running('queue/test/stub.sh'), ['outer', 'stub'])
      assert.deepStrictEqual(yield* running('queue/test/note.sh'), ['handed', 'note'])
      assert.deepStrictEqual(yield* running('queue/helper.py'), ['python'])
    }),
  )

  it.effect('leaves the tests of a program further down alone when the one on top changes', () =>
    Effect.gen(function* () {
      assert.deepStrictEqual(yield* selected('queue/test/outer.sh'), ['outer', 'tree'])
    }),
  )

  // 2026-12-24: 631 of 728 tests a gate left out stood behind `tooling/test-select/main.ts` because a module they load spells
  // another `main.ts` or a longer name, and with that reason none was asked whether anything it reads had moved.
  it.effect('follows a main.ts to the tests that name its folder or sit beside it, not to those that start another one', () =>
    Effect.gen(function* () {
      assert.deepStrictEqual((yield* selected('queue/pick/main.ts')).toSorted(), ['beside', 'escaped', 'joined', 'pathed', 'tree'])
    }),
  )

  // 2026-12-25: 91 of the tests a gate left out hung on `apps/cli/src/main.ts` alone. Its folder is called `src`, like the one
  // of `docs/src/main.ts`, and a hint that tells a person to run the CLI counted as a module that starts it.
  // The same day `plugins/plugin-manager/src/marketplace.ts`, which starts git and names `features.json` in two sentences
  // that tell a person what to do, had 292 and 324 left-out tests of two gates count as readers of any plugin's list.
  it.effect('follows a main.ts in src to the tests that name its package or load a module of it, not to a hint or a sentence', () =>
    Effect.gen(function* () {
      assert.deepStrictEqual((yield* selected('queue/app/src/main.ts')).toSorted(), ['both', 'built', 'packaged', 'tree'])
    }),
  )
})
