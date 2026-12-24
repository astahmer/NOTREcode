import * as NodeServices from '@effect/platform-node/NodeServices'
import { SqliteClient } from '@effect/sql-sqlite-node'
import { assert, describe, it } from '@effect/vitest'
import { Clock, Effect, FileSystem, Path } from 'effect'
import { SqlClient } from 'effect/sql'
import { runCliIn } from '@notrecode/cli-testing'
import { recordOutput } from '@notrecode/cli-testing/recording'
import { scratch, withScript } from '@notrecode/cli-testing/scratch'

/** One scripted turn that reads a file and answers: an `agent.turn` run with a model call, a tool call and usage. */
const script = JSON.stringify([
  { text: ['Reading.'], toolCalls: [{ name: 'fs_read', params: { path: 'notes.txt' } }], usage: { inputTokens: 10, outputTokens: 3 } },
  { text: ['It says hello.'], usage: { inputTokens: 12, outputTokens: 4 } },
])

describe('traces, run inspector and health on the CLI', () => {
  it.live(
    'a traced turn is listed by `notre traces list`, opened by `notre traces get`, joined by `notre runs inspect`; `notre health list` shows background failures',
    () =>
      Effect.gen(function* () {
        const dirs = yield* scratch
        const fs = yield* FileSystem.FileSystem
        const path = yield* Path.Path
        yield* fs.writeFileString(path.join(dirs.home, 'config.json'), JSON.stringify({ plugins: { builtin: { tracing: { enabled: true } } } }))
        yield* dirs.write('notes.txt', 'hello\n')
        const scriptFile = yield* withScript(dirs, script)
        const notre = (...args: ReadonlyArray<string>) => runCliIn({ home: dirs.home, project: dirs.project, args, env: scriptFile })

        const turn = yield* notre('chat', 'new', 'What does notes.txt say?', '--yes')
        assert.isTrue(turn.success, turn.output)

        const runs = yield* notre('runs', 'list', '--json')
        const runId = /"runId": "([^"]+)"/u.exec(runs.stdout)?.[1] ?? ''
        assert.notStrictEqual(runId, '', runs.output)

        const listed = yield* notre('traces', 'list', '--run-id', runId)
        assert.isTrue(listed.success, listed.output)
        assert.include(listed.stdout, 'op agent.run')
        assert.include(listed.stdout, runId)
        const traceId = /([0-9a-f]{32})\s*$/mu.exec(listed.stdout)?.[1] ?? ''
        assert.notStrictEqual(traceId, '', listed.output)

        const trace = yield* notre('traces', 'get', traceId)
        assert.isTrue(trace.success, trace.output)
        assert.include(trace.stdout, 'op runs.drive')
        assert.include(trace.stdout, 'op models.invoke')
        assert.include(trace.stdout, 'op usage.record')

        const inspected = yield* notre('runs', 'inspect', runId)
        assert.isTrue(inspected.success, inspected.output)
        assert.include(inspected.stdout, `run ${runId} · agent.turn · completed`)
        assert.include(inspected.stdout, 'timeline')
        assert.include(inspected.stdout, 'op usage.record')
        assert.include(inspected.stdout, 'default  2 call(s)')

        const healthy = yield* notre('health', 'list')
        assert.isTrue(healthy.success, healthy.output)
        assert.include(healthy.stdout, 'healthy: no background failure recorded.')

        // A plugin's swallowed failure, as models and the inbox now report it (`reportHealth` → health.report).
        const failure = JSON.stringify({
          source: 'usage.record',
          problem: 'a model call was not recorded',
          hint: 'Check that NOTRECODE_HOME is writable.',
          error: 'database is locked',
        })
        for (let attempt = 0; attempt < 3; attempt++) assert.isTrue((yield* notre('ops', 'run', 'health.report', failure)).success)
        const failing = yield* notre('health', 'list')
        assert.include(failing.stdout, 'FAILING usage.record ×3')
        const inbox = yield* notre('inbox', '--json')
        assert.include(inbox.stdout, 'usage.record keeps failing (3×)')

        const replace: ReadonlyArray<readonly [string, string]> = [
          [runId, '<run>'],
          [traceId, '<trace>'],
          [dirs.root, '<tmp>'],
        ]
        const ids = (text: string) =>
          text
            .replace(/\b[0-9a-f]{32}\b/gu, '<trace>')
            .replace(/\b[0-9a-f]{16}\b/gu, '<span>')
            .replace(/\b[0-9a-f]{8}-[0-9a-f-]{27}\b/gu, '<id>')
            .replace(/ +\d+\.\d (?= )/gu, match => ' '.repeat(match.length - 3) + 'n.n')
        yield* recordOutput({
          directory: 'plugins/tracing/artifacts',
          name: 'traces-list',
          command: `notre traces list --run-id <run>`,
          text: ids(listed.output),
          replace,
        })
        yield* recordOutput({
          directory: 'plugins/tracing/artifacts',
          name: 'traces-get',
          command: 'notre traces get <trace>',
          text: ids(trace.output),
          replace,
        })
        yield* recordOutput({
          directory: 'plugins/tracing/artifacts',
          name: 'runs-inspect',
          command: 'notre runs inspect <run>',
          text: ids(inspected.output),
          replace,
        })
        yield* recordOutput({
          directory: 'plugins/health/artifacts',
          name: 'health-list',
          command: 'notre health list   # after 3 reported usage.record failures',
          text: failing.output,
          replace,
        })
        yield* recordOutput({
          directory: 'plugins/health/artifacts',
          name: 'health-inbox',
          command: 'notre inbox   # the third failure notified the inbox once',
          text: ids(inbox.output),
          replace,
        })
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer), Effect.orDie),
    // Seven in-process CLI invocations, each booting the runtime on a fresh SQLite home.
    30_000,
  )

  it.live(
    '`notre traces stops` lists when the server answered nobody, longest first, and names the work that held it',
    () =>
      Effect.gen(function* () {
        const dirs = yield* scratch
        const fs = yield* FileSystem.FileSystem
        const path = yield* Path.Path
        // The command's own work must not add a stop of its own on a slow machine.
        const config = { stops: { minMillis: 60_000 } }
        yield* fs.writeFileString(path.join(dirs.home, 'config.json'), JSON.stringify({ plugins: { builtin: { tracing: { enabled: true, config } } } }))
        const notre = (...args: ReadonlyArray<string>) => runCliIn({ home: dirs.home, project: dirs.project, args })

        const quiet = yield* notre('traces', 'stops')
        assert.isTrue(quiet.success, quiet.output)
        assert.include(quiet.stdout, 'no stop of the server in this window')

        const now = yield* Clock.currentTimeMillis
        const stop = (at: number, ms: number, load: number, work: ReadonlyArray<{ name: string; caller: string | null; ms: number }>) =>
          Effect.gen(function* () {
            const sql = yield* SqlClient.SqlClient
            yield* sql`INSERT INTO server_stops (at_ms, ms, load, pid, work) VALUES (${at}, ${ms}, ${load}, ${1}, ${JSON.stringify(work)})`
          })
        yield* Effect.all([
          stop(now - 120_000, 400, 6.5, []),
          stop(now - 60_000, 2_600, 21.4, [
            { name: 'SELECT body FROM messages WHERE thread = ?', caller: 'op threads.turns', ms: 2_300 },
            { name: 'op ui.contributions', caller: null, ms: 200 },
          ]),
        ]).pipe(Effect.provide(SqliteClient.layer({ filename: path.join(dirs.home, 'data', 'notrecode.sqlite') })))

        const listed = yield* notre('traces', 'stops')
        assert.isTrue(listed.success, listed.output)
        assert.match(listed.stdout, /2600 +21\.4 +2300 +SELECT body FROM messages[^\n]*\n[^\n]* 400 +6\.5 +- +no name/u)
        assert.include(listed.stdout, '2300 ms  1 stop(s)  SELECT body FROM messages WHERE thread = ? · from op threads.turns')
        assert.include(listed.output, '2 stop(s), 3000 ms together, longest 2600 ms, 50 ms of each minute; 500 ms without a name')

        yield* recordOutput({
          directory: 'plugins/tracing/artifacts',
          name: 'traces-stops',
          command: 'notre traces stops   # after two stops of the server',
          text: listed.output,
          replace: [[dirs.root, '<tmp>']],
        })
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer), Effect.orDie),
    // Two in-process CLI invocations, each booting the runtime on a fresh SQLite home.
    30_000,
  )
})
