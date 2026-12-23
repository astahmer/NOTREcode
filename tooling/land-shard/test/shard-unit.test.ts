import * as NodeServices from '@effect/platform-node/NodeServices'
import { assert, describe, it } from '@effect/vitest'
import { Effect, FileSystem, Path, Schema, Stream } from 'effect'
import { ChildProcess, ChildProcessSpawner } from 'effect/process'
import { TestSelectCore } from '@notrecode/project-checks/test-select'

/**
 * `shard-unit.ts` against the fake fleet the shell stubs carry: the queue hands out chunks, a dead host's chunks are
 * retried elsewhere, a selected list and an empty one behave, and a reserve host joins only under the minimum capacity.
 * The `--record` case runs one real local static shard through a fake pnpm and checks the merged record, scaled
 * durations, read traces and coverage.
 */
const timeout = 90_000
const queueStub = new URL('./queue-stub.sh', import.meta.url).pathname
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

const runStub = (stub: string) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem
    const result = yield* exec({ command: 'bash', args: [stub], env: { STUB_DEBUG: '1' } })
    const kept = /kept (\S+)/u.exec(result.stderr)?.[1]
    if (result.code !== 0 || !/pass=[1-9]\d* fail=0/u.test(result.stdout)) {
      const evidence: Array<string> = []
      if (kept !== undefined) {
        for (const run of ['run1', 'run2', 'run3']) {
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

const recordFixture = Effect.gen(function* () {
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
printf '%s %s %s %s\n' "\${NOTRECODE_TRACE_READS:-}" "\${NOTRECODE_TRACE_COVERAGE:-}" "\${NOTRECODE_TEST_DATABASE_COPY:-}" "\${VITEST_FS_MODULE_CACHE:-}" >"${root}/vitest.env"
mkdir -p "${cache}" node_modules/.vitest/reads node_modules/.vitest/coverage
printf '{"file":"a.test.ts","passed":true,"modules":{"m1.ts":${shared},"a.ts":{"blob":"a","opaque":"no source map"}}}' >node_modules/.vitest/coverage/a.test.ts.json
printf '{"file":"b.test.ts","passed":false,"modules":{"m1.ts":${shared}}}' >node_modules/.vitest/coverage/b.test.ts.json
printf '{"version":2,"projects":{"unit":{"modules":["m1","m2"],"files":{"a.test.ts":{"at":1,"deps":[0,1]},"b.test.ts":{"at":2,"deps":[1]}},"config":{"at":1,"deps":[0]}}}}' >"${cache}/dependencies.json"
printf '{"version":1,"projects":{"unit":{"files":{"a.test.ts":{"duration":1000},"b.test.ts":{"duration":2000,"failed":true}}}}}' >"${cache}/results.json"
printf '{"file":"a.test.ts","read":["data/a.txt"],"listed":["data"],"probed":["data/missing.txt"]}' >node_modules/.vitest/reads/a.test.ts.json
printf ' Test Files  2 passed (2)\\n      Tests  2 passed (2)\\n'
exit 0
`,
  )
  yield* fs.chmod(pnpm, 0o755)
  const hosts = path.join(root, 'hosts.tsv')
  const durations = path.join(root, 'results.json')
  yield* fs.writeFileString(hosts, 'local local 22 10 4 4.8\n')
  yield* fs.writeFileString(durations, '{"version":1,"projects":{"unit":{"files":{}}}}')
  const result = yield* exec({
    command: globalThis.process.execPath,
    args: [path.resolve(import.meta.dirname, '..', 'shard-unit.ts'), tree, out, '--record'],
    env: {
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
  if (result.code !== 0) {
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

describe('shard-unit', () => {
  /**
   * The two stub cases are a fleet of fake *Linux* hosts: the probe a shard host answers reads `/proc/loadavg`,
   * `/proc/meminfo` and `ps -eLo cls=`. Off Linux each fake host answers nothing, reads as unusable, and only the local
   * host runs chunks, so the cases assert a fleet this machine cannot simulate. The `--record` case is local and runs
   * everywhere.
   */
  const notLinux = globalThis.process.platform !== 'linux'

  it.effect.skipIf(notLinux)(
    'the shared queue, its reds, a dead host and a selection against the fake fleet',
    () => runStub(queueStub).pipe(Effect.provide(NodeServices.layer)),
    timeout,
  )

  it.effect.skipIf(notLinux)(
    'a reserve host joins only when the capacity others offer is under the minimum',
    () => runStub(reserveStub).pipe(Effect.provide(NodeServices.layer)),
    timeout,
  )

  it.effect(
    '--record runs a local static shard, merges the modules and durations, and keeps the read traces and the coverage',
    () =>
      Effect.scoped(
        Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem
          const path = yield* Path.Path
          const { root, read } = yield* recordFixture
          assert.strictEqual((yield* read('rc')).trim(), '0')
          assert.match(yield* read('tests.log'), /^=== shard local\n/u)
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
            listed: ['data'],
            probed: ['data/missing.txt'],
          })
          // Coverage needs one module graph per test file, so the recording isolates them.
          assert.match(yield* fs.readFileString(path.join(root, 'vitest.args')), / --isolate /u)
          assert.strictEqual((yield* fs.readFileString(path.join(root, 'vitest.env'))).trim(), '1 1 0 false')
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
})
