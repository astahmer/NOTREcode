import * as NodeServices from '@effect/platform-node/NodeServices'
import { assert, describe, it } from '@effect/vitest'
import { Effect, FileSystem, Path, Schema, Stream } from 'effect'
import { ChildProcess, ChildProcessSpawner } from 'effect/process'
import { TestSelectCore } from '@notrecode/project-checks/test-select'

/**
 * `shard-unit.ts` against the fake fleet the shell stubs carry: the queue hands out files, a dead host's files are
 * retried elsewhere, a selected list and an empty one behave, and a reserve host joins only under the minimum capacity.
 * The `--record` case runs one real local static shard through a fake pnpm and checks the merged record, scaled
 * durations, read traces and coverage.
 */
const timeout = 90_000
const queueStub = new URL('./queue-stub.sh', import.meta.url).pathname
const shardUnit = new URL('../shard-unit.ts', import.meta.url).pathname
const reserveStub = new URL('./reserve-stub.sh', import.meta.url).pathname

const exec = (input: { readonly command: string; readonly args: ReadonlyArray<string>; readonly cwd?: string; readonly env?: Record<string, string> }) =>
  Effect.scoped(
    Effect.gen(function* () {
      const spawner = yield* ChildProcessSpawner.ChildProcessSpawner
      const handle = yield* spawner.spawn(
        ChildProcess.make(input.command, [...input.args], {
          cwd: input.cwd,
          env: input.env,
          extendEnv: true,
          stdin: 'ignore',
        }),
      )
      const [exitCode, stdout, stderr] = yield* Effect.all(
        [handle.exitCode, Stream.mkString(Stream.decodeText(handle.stdout)), Stream.mkString(Stream.decodeText(handle.stderr))],
        { concurrency: 'unbounded' },
      )

      return { code: Number(exitCode), stdout, stderr }
    }),
  )

/** One part of a stub: each builds a fake fleet of its own, so the parts share nothing. */
const runStub = (stub: string, part: string) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem
    const result = yield* exec({ command: 'bash', args: [stub, shardUnit, part], env: { STUB_DEBUG: '1' } })
    const kept = /kept (\S+)/u.exec(result.stderr)?.[1]
    if (result.code !== 0 || !/pass=[1-9]\d* fail=0/u.test(result.stdout)) {
      const evidence: Array<string> = []
      if (kept !== undefined) {
        const runs = (yield* fs.readDirectory(kept)).filter(name => /^(run|rec)\w+$/u.test(name))
        for (const run of runs.sort()) {
          const dir = `${kept}/${run}`
          const files = yield* fs.readDirectory(dir).pipe(Effect.orElseSucceed((): ReadonlyArray<string> => []))
          for (const name of files.filter(name => /\.(log|note|failed|counts|rc|shipped)$|^hosts\.active$/u.test(name)).sort()) {
            const text = yield* fs.readFileString(`${dir}/${name}`).pipe(Effect.orElseSucceed(() => ''))
            evidence.push(`--- ${run}/${name}\n${text}`)
          }
        }
        const calls = yield* fs.readFileString(`${kept}/calls`).pipe(Effect.orElseSucceed(() => ''))
        evidence.push(`--- calls\n${calls}`)
        yield* fs.remove(kept, { recursive: true, force: true }).pipe(Effect.ignore)
      }
      assert.fail(`${result.stdout}\n${result.stderr}\n${evidence.join('\n')}`)
    }
    if (kept !== undefined) yield* fs.remove(kept, { recursive: true, force: true }).pipe(Effect.ignore)

    return result
  })

const ModuleRef = Schema.Struct({ at: Schema.optionalKey(Schema.Number), deps: Schema.Array(Schema.Number) })
const Dependencies = Schema.Struct({
  version: Schema.Number,
  projects: Schema.Record(
    Schema.String,
    Schema.Struct({
      modules: Schema.Array(Schema.String),
      files: Schema.Record(Schema.String, ModuleRef),
      config: Schema.optionalKey(ModuleRef),
    }),
  ),
})
const Results = Schema.Struct({
  projects: Schema.Record(
    Schema.String,
    Schema.Struct({
      files: Schema.Record(Schema.String, Schema.Struct({ duration: Schema.Number, failed: Schema.optionalKey(Schema.Boolean) })),
    }),
  ),
})
const Reads = Schema.Struct({
  files: Schema.Record(Schema.String, Schema.Unknown),
})
const decodeDependencies = Schema.decodeUnknownSync(Schema.fromJsonString(Dependencies))
const decodeResults = Schema.decodeUnknownSync(Schema.fromJsonString(Results))
const decodeReads = Schema.decodeUnknownSync(Schema.fromJsonString(Reads))

/** One module record two recorded files observed alike (tooling/vitest/trace-coverage.ts writes one per file). */
const shared = JSON.stringify({ blob: 'm1', skeleton: 's', called: { '@f:0': 'h' }, bindings: { f: '0:h' }, loads: [] })

/** `earlier`: the `rc` of a round of the same commit that already ran a.test.ts, handed over as `SHARD_EARLIER`. */
const recordFixture = Effect.fnUntraced(function* (earlier?: string) {
  const fs = yield* FileSystem.FileSystem
  const path = yield* Path.Path
  const root = yield* fs.makeTempDirectoryScoped({ prefix: 'notrecode-shard-record-' })
  const tree = path.join(root, 'tree')
  const bin = path.join(root, 'bin')
  const out = path.join(root, 'out')
  const cache = 'node_modules/.vitest/vitest/da39a3ee5e6b4b0d3255bfef95601890afd80709'
  yield* fs.makeDirectory(path.join(tree, cache), { recursive: true })
  yield* fs.makeDirectory(bin, { recursive: true })
  const pnpm = path.join(bin, 'pnpm')
  yield* fs.writeFileString(
    pnpm,
    `#!/usr/bin/env bash
set -u
if [ "\${1:-} \${2:-} \${3:-}" = "exec vitest list" ]; then
  for a in "$@"; do case "$a" in --json=*) json=\${a#--json=} ;; esac; done
  printf '[{"file":"${tree}/a.test.ts"},{"file":"${tree}/b.test.ts"}]' >"$json"
  exit 0
fi
if [ "\${1:-}" = "install" ]; then exit 0; fi
printf '%s\n' "$*" >"${root}/vitest.args"
printf '%s %s %s %s %s\n' "\${NOTRECODE_TRACE_READS:-}" "\${NOTRECODE_TRACE_COVERAGE:-}" "\${NOTRECODE_TEST_DATABASE_COPY:-}" "\${NOTRECODE_TEST_BOOT:-}" "\${VITEST_FS_MODULE_CACHE:-}" >"${root}/vitest.env"
mkdir -p "${cache}" node_modules/.vitest/reads node_modules/.vitest/coverage
printf '{"file":"a.test.ts","passed":true,"modules":{"m1.ts":${shared},"a.ts":{"blob":"a","opaque":"no source map"}}}' >node_modules/.vitest/coverage/a.test.ts.json
printf '{"file":"b.test.ts","passed":false,"modules":{"m1.ts":${shared}}}' >node_modules/.vitest/coverage/b.test.ts.json
printf '{"version":2,"projects":{"unit":{"modules":["m1","m2"],"files":{"a.test.ts":{"at":1,"deps":[0,1]},"b.test.ts":{"at":2,"deps":[1]}},"config":{"at":1,"deps":[0]}}}}' >"${cache}/dependencies.json"
printf '{"version":1,"projects":{"unit":{"files":{"a.test.ts":{"duration":1000},"b.test.ts":{"duration":2000,"failed":true}}}}}' >"${cache}/results.json"
printf '{"file":"a.test.ts","read":["data/a.txt"],"listed":["data","docs"],"walked":["docs"],"probed":["data/missing.txt"]}' >node_modules/.vitest/reads/a.test.ts.json
printf ' ✓ |unit| a.test.ts (3 tests | 1 skipped) 9ms\\n Test Files  2 passed (2)\\n      Tests  2 passed (2)\\n'
exit 0
`,
  )
  yield* fs.chmod(pnpm, 0o755)
  const hosts = path.join(root, 'hosts.tsv')
  const durations = path.join(root, 'results.json')
  yield* fs.writeFileString(hosts, 'local local 22 10 4 4.8\n')
  yield* fs.writeFileString(durations, '{"version":1,"projects":{"unit":{"files":{}}}}')
  const before = path.join(root, 'before')
  if (earlier !== undefined) {
    const kept = path.join(before, 'box.log.cache')
    yield* fs.makeDirectory(kept, { recursive: true })
    yield* fs.makeDirectory(path.join(before, 'queue'))
    const rows = { projects: { unit: { modules: ['early'], files: { 'a.test.ts': { deps: [0] } } } } }
    yield* Effect.forEach(
      [
        ['rc', `${earlier}\n`],
        ['queue/record-box.files', 'a.test.ts\n'],
        ['box.log', ''],
        ['tests.log', '=== shard box\nthe earlier round\n'],
        ['box.log.cache/host', 'box\n'],
        ['box.log.cache/speed', '1\n'],
        ['box.log.cache/files', 'a.test.ts\n'],
        ['box.log.cache/dependencies.json', JSON.stringify(rows)],
        ['box.log.cache/results.json', '{"projects":{"unit":{"files":{"a.test.ts":{"duration":70}}}}}'],
      ] as const,
      ([name, text]) => fs.writeFileString(path.join(before, name), text),
      { discard: true },
    )
  }
  const result = yield* exec({
    command: globalThis.process.execPath,
    args: [shardUnit, tree, out, '--record'],
    env: {
      SHARD_EARLIER: earlier === undefined ? '' : before,
      SHARD_HOSTS_FILE: hosts,
      SHARD_DURATIONS: durations,
      SHARD_REMOTE_ROOT: path.join(root, 'remote'),
      SHARD_LAND_LOCK: path.join(root, 'no-land-lock'),
      // The recording is what `--record` is for, so this case asks for the traces and the coverage instead of inheriting
      // them: `extendEnv` keeps main-check's own `SHARD_COVERAGE=0` (it runs its shard without coverage to stay fast) on
      // the host that runs the whole project, which dropped `--isolate` and the merged records on that host alone.
      SHARD_COVERAGE: '1',
      SHARD_TRACE: '1',
      // Named, not looked up: a host whose own pnpm comes first on a spawned child's PATH (emi) ran it instead of this
      // fake and `pnpm exec vitest` failed there with `Command "vitest" not found`.
      SHARD_PNPM: pnpm,
      PATH: `${bin}:${globalThis.process.env['PATH'] ?? ''}`,
    },
  })
  if (result.code !== (earlier === '1' ? 1 : 0)) {
    const listed = yield* fs.readDirectory(out).pipe(Effect.orElseSucceed((): ReadonlyArray<string> => []))
    const names = [...listed].sort()
    const details: Array<string> = []
    const wanted = /\.(note|err|log|rc|active|txt)$/u
    for (const name of names.filter(name => wanted.test(name))) {
      details.push(`--- ${name}\n${yield* fs.readFileString(path.join(out, name)).pipe(Effect.orElseSucceed(() => ''))}`)
    }
    assert.fail(`shard-unit --record exited ${String(result.code)}\n${result.stdout}\n${result.stderr}\n${details.join('\n')}`)
  }
  const read = (file: string) => fs.readFileString(path.join(out, file))

  return { root, out, read }
})

const stubCases = [
  ['the shared queue: every file once where the plan puts it, a red file leaves the run at 1', queueStub, 'green'],
  ['a host that dies stops claiming, and the others run its files', queueStub, 'dead'],
  ['a helper that never ends its batch: a free host takes the files back, and its run there is ended', queueStub, 'late'],
  ['a file that helper had ended red counts, though it is green elsewhere', queueStub, 'late-red'],
  ['a red of the run that took its files over counts', queueStub, 'late-taken'],
  ['files planned for a helper that is already late run elsewhere', queueStub, 'late-plan'],
  ['a healthy helper that is only the last to end keeps its files', queueStub, 'late-healthy'],
  ['every host drops its first batch: the rest is retried, and never green when none completes', queueStub, 'dropped'],
  ['a selected list runs alone, and an empty one runs nothing', queueStub, 'selected'],
  ["the line's own host-bound file also runs on one other host", queueStub, 'away'],
  ["the line's own file when the other host dies, none answers or it is quarantined", queueStub, 'away-lost'],
  ['the queue host waits for the floor while the others start', queueStub, 'floor'],
  ['the last host runs everything left in one run: alone from the start, and after the other one dropped out halfway', queueStub, 'alone'],
  ['a prepared tree is not sent again, unless it or the host changed', queueStub, 'prepared'],
  ['a preparation that died, one still running, and a host without a needed program', queueStub, 'unprepared'],
  ['a gate runs every batch through the verdict store, and only this host signs', queueStub, 'stored'],
  ['a host marked `forks` runs its batches in worker processes, the others keep the pool', queueStub, 'pool'],
  ['a reserve host joins only when the capacity others offer is under the minimum', reserveStub, 'capacity'],
  ['a record run takes a landing host at once, at two workers', reserveStub, 'record'],
  ['an old record: a landing host at its most, giving way to its gates', reserveStub, 'record-old'],
  ['a record run ends at its total limit and names the files that did not run', reserveStub, 'limit'],
] as const

describe.concurrent('shard-unit', () => {
  /**
   * The stub cases are a fleet of fake *Linux* hosts: the probe a shard host answers reads `/proc/loadavg`,
   * `/proc/meminfo` and `ps -eLo cls=`. Off Linux each fake host answers nothing, reads as unusable, and only the local
   * host runs files, so the cases assert a fleet this machine cannot simulate. The `--record` case is local and runs
   * everywhere.
   */
  const notLinux = globalThis.process.platform !== 'linux'

  for (const [title, stub, part] of stubCases) it.effect.skipIf(notLinux)(title, () => runStub(stub, part).pipe(Effect.provide(NodeServices.layer)), timeout)

  it.effect(
    '--record runs a local static shard, merges the modules and durations, and keeps the read traces and the coverage',
    () =>
      Effect.scoped(
        Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem
          const path = yield* Path.Path
          const { root, read } = yield* recordFixture()
          assert.strictEqual((yield* read('rc')).trim(), '0')
          assert.match(yield* read('tests.log'), /^=== shard local\n/u)
          assert.match(yield* read('shards.note'), /; skipped tests: a\.test\.ts 1\/3 on local$/mu)
          const dependencies = decodeDependencies(yield* read('dependencies.json'))
          assert.deepStrictEqual(dependencies.projects['unit'], {
            modules: ['m1', 'm2'],
            files: { 'a.test.ts': { at: 1, deps: [0, 1] }, 'b.test.ts': { at: 2, deps: [1] } },
            config: { at: 1, deps: [0] },
          })
          const results = decodeResults(yield* read('results.json'))
          assert.deepStrictEqual(results.projects['unit']?.files, {
            'a.test.ts': { duration: 4800 },
            'b.test.ts': { duration: 9600, failed: true },
          })
          const reads = decodeReads(yield* read('reads.json'))
          assert.deepStrictEqual(reads.files['a.test.ts'], {
            read: ['data/a.txt'],
            listed: ['data', 'docs'],
            walked: ['docs'],
            probed: ['data/missing.txt'],
            complete: false,
          })
          // Coverage needs one module graph per test file, so the recording isolates them.
          assert.match(yield* fs.readFileString(path.join(root, 'vitest.args')), / --isolate /u)
          assert.strictEqual((yield* fs.readFileString(path.join(root, 'vitest.env'))).trim(), '1 1 0 full false')
          // The module record both files observed alike is stored once, and the selector reads the merged file back.
          const merged = yield* read('coverage.json')
          assert.strictEqual(merged.split('"blob":"m1"').length - 1, 1)
          const checkout = path.join(root, 'checkout')
          yield* fs.makeDirectory(path.join(checkout, 'node_modules/.vitest'), { recursive: true })
          yield* fs.writeFileString(path.join(checkout, 'node_modules/.vitest/coverage.json'), merged)
          const coverage = yield* TestSelectCore.coverageOf(checkout)
          if (coverage._tag === 'None') return assert.fail('the merged coverage.json does not decode')
          assert.deepStrictEqual(coverage.value.get('a.test.ts'), {
            file: 'a.test.ts',
            passed: true,
            modules: { 'm1.ts': JSON.parse(shared), 'a.ts': { blob: 'a', opaque: 'no source map' } },
          })
          assert.strictEqual(coverage.value.get('b.test.ts')?.passed, false)
        }),
      ).pipe(Effect.provide(NodeServices.layer)),
    timeout,
  )

  it.effect(
    '--record after an earlier round of the commit runs only the other files, and its record and verdict hold both',
    () =>
      Effect.scoped(
        Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem
          const path = yield* Path.Path
          const { root, read } = yield* recordFixture('1')
          assert.match(yield* fs.readFileString(path.join(root, 'vitest.args')), / b\.test\.ts$/mu)
          assert.notMatch(yield* fs.readFileString(path.join(root, 'vitest.args')), /a\.test\.ts/u)
          // The other files are green, the earlier round had a red.
          assert.strictEqual((yield* read('rc')).trim(), '1')
          assert.match(yield* read('tests.log'), /^=== shard box\nthe earlier round\n=== shard local\n/u)
          assert.match(yield* read('shards.note'), / 1 file\(s\) of an earlier round;/u)
          const unit = decodeDependencies(yield* read('dependencies.json')).projects['unit']
          assert.deepStrictEqual(
            Object.entries(unit?.files ?? {}).map(([file, row]) => [file, row.deps.map(at => unit?.modules[at])]),
            [
              ['a.test.ts', ['early']],
              ['b.test.ts', ['m2']],
            ],
          )
          assert.deepStrictEqual(Object.keys(decodeResults(yield* read('results.json')).projects['unit']?.files ?? {}), ['a.test.ts', 'b.test.ts'])
        }),
      ).pipe(Effect.provide(NodeServices.layer)),
    timeout,
  )

  it.effect(
    '--record runs every file again when the earlier round gave no verdict',
    () =>
      Effect.scoped(
        Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem
          const path = yield* Path.Path
          const { root, read } = yield* recordFixture('77')
          const args = yield* fs.readFileString(path.join(root, 'vitest.args'))
          assert.match(args, /a\.test\.ts/u)
          assert.match(args, /b\.test\.ts/u)
          assert.match(yield* read('shards.note'), / earlier round not used \(rc 77\);/u)
        }),
      ).pipe(Effect.provide(NodeServices.layer)),
    timeout,
  )
})
