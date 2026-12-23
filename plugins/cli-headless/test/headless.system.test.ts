import * as NodeServices from '@effect/platform-node/NodeServices'
import { assert, describe, it } from '@effect/vitest'
import { Deferred, Effect, FileSystem, Path, Schema } from 'effect'
import { processWorkspace as workspace, spawnNotre as notre } from '@notrecode/cli-testing/process'

const RunState = Schema.Struct({ state: Schema.String })

describe('notre -p as a process', () => {
  it.live(
    'printf … | notre -p --output-format stream-json: JSON lines on stdout, nothing on stderr, exit 0',
    () =>
      Effect.gen(function* () {
        const dirs = yield* workspace
        yield* dirs.write('notes.txt', 'hello world\n')
        const script = yield* dirs.script('read.json', [
          { text: ['Reading.'], toolCalls: [{ name: 'fs_read', params: { path: 'notes.txt' } }] },
          { text: ['Done.'] },
        ])
        const ran = yield* notre({
          args: ['-p', '--output-format', 'stream-json'],
          stdin: 'read notes.txt',
          env: { NOTRECODE_HOME: dirs.home, NOTRECODE_PROJECT: dirs.project, NOTRECODE_SCRIPTED_MODEL: script },
        })
        assert.strictEqual(ran.exitCode, 0, ran.stderr)
        assert.strictEqual(ran.stderr, '')
        const types = ran.stdout
          .trim()
          .split('\n')
          .map(line => Schema.decodeUnknownSync(Schema.fromJsonString(Schema.Struct({ type: Schema.String })))(line).type)
        assert.strictEqual(types[0], 'system')
        assert.strictEqual(types.at(-1), 'result')
        assert.include(types, 'tool_result')
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
    30_000,
  )

  it.live(
    'notre -p that delegates waits for its subagent and answers with the turn its report woke',
    () =>
      Effect.gen(function* () {
        const dirs = yield* workspace
        const fs = yield* FileSystem.FileSystem
        const path = yield* Path.Path
        // `match` keeps each conversation on its own turns: the coordinator delegates, rests, then is woken by the report.
        const script = yield* dirs.script('delegate.json', [
          { match: 'coordinate:', toolCalls: [{ name: 'agent_delegate', params: { tasks: [{ task: 'child: write a.txt' }] } }] },
          { match: 'coordinate:', text: ['Delegated; ending my turn.'] },
          { match: 'child:', toolCalls: [{ name: 'fs_write', params: { path: 'a.txt', content: 'A' } }] },
          { match: 'child:', text: ['Wrote a.txt.'] },
          // `delegation.handbackAdvice` is on by default (plans/32, owner 2026-12-20): one judge call reads the child's answer.
          { match: '^"Question: Did this subagent finish', text: ['{"verdict":"pass"}'] },
          { match: 'coordinate:', text: ['FINAL: the child wrote a.txt.'] },
        ])
        const env = { NOTRECODE_HOME: dirs.home, NOTRECODE_PROJECT: dirs.project, NOTRECODE_SCRIPTED_MODEL: script }
        // A child's tool call has nobody to approve it in a headless run: full access, as an eval home sets.
        assert.strictEqual((yield* notre({ args: ['config', 'set', 'approvals.mode', '"full-access"', '--json'], env })).exitCode, 0)
        const ran = yield* notre({ args: ['-p', 'coordinate: delegate writing a.txt', '--output-format', 'json'], env })
        assert.strictEqual(ran.exitCode, 0, ran.stderr)
        const result = Schema.decodeUnknownSync(Schema.fromJsonString(Schema.Struct({ result: Schema.String, state: Schema.String })))(ran.stdout.trim())
        assert.strictEqual(result.state, 'completed')
        assert.include(result.result, 'FINAL: the child wrote a.txt.', 'the answer is the woken turn’s, not the delegating one’s')
        assert.strictEqual(yield* fs.readFileString(path.join(dirs.project, 'a.txt')), 'A')
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
    // Three agent turns, a judge call and a trigger fire in one process, plus a `config set` process: twice the single-turn tests' bound.
    60_000,
  )

  it.live(
    'Ctrl-C mid-turn interrupts the run (agent.interrupt), exits 130, and the run is cancelled',
    () =>
      Effect.gen(function* () {
        const dirs = yield* workspace
        // `shell.run` parks on approval; --yes answers it, and `runs.approve` then drives the resumed run in this process.
        // The interrupt lands there (the second `running`), while the approved tool runs: the driver must survive it.
        const script = yield* dirs.script('slow.json', [{ toolCalls: [{ name: 'shell_run', params: { command: '/bin/sleep 1' } }] }, { text: ['never'] }])
        const env = { NOTRECODE_HOME: dirs.home, NOTRECODE_PROJECT: dirs.project, NOTRECODE_SCRIPTED_MODEL: script }
        const sent = yield* Deferred.make<void>()
        let running = 0
        const ran = yield* notre({
          args: ['-p', 'wait a bit', '--yes', '--output-format', 'stream-json'],
          env,
          onStdoutLine: (line, signal) => {
            if (!(line.includes('"type":"run"') && line.includes('"state":"running"'))) return Effect.void
            running += 1
            return running === 2 ? Effect.andThen(signal('SIGINT'), Deferred.succeed(sent, undefined)) : Effect.void
          },
        })
        assert.isTrue(yield* Deferred.isDone(sent), ran.stdout)
        assert.strictEqual(ran.exitCode, 130, ran.stderr)
        const runId = /"runId":"([^"]+)"/.exec(ran.stdout)?.[1] ?? ''
        const shown = yield* notre({ args: ['runs', 'show', runId, '--json'], env })
        assert.strictEqual(
          Schema.decodeUnknownSync(Schema.fromJsonString(RunState))(shown.stdout).state,
          'cancelled',
          `${ran.stdout
            .split('\n')
            .map(line => line.slice(0, 160))
            .join('\n')}\nSTDERR ${ran.stderr}`,
        )
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
    30_000,
  )
})
