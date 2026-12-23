import * as NodeServices from '@effect/platform-node/NodeServices'
import { assert, describe, it } from '@effect/vitest'
import { Config, Effect, FileSystem, Option, Path, Schema } from 'effect'
import { type CliResult, runCliIn } from '@notrecode/cli-testing'
import { scratch, type Scratch, withScript } from '@notrecode/cli-testing/scratch'
import { notre, remoteParity } from './parity.ts'
import { writeRecording } from '@notrecode/cli-testing/scrub'

/**
 * Batch B6a: the commands that stay hand-written and take `--remote` (`status`, `ops run`, `tool` and the six thread
 * commands that are not a stream). Each baseline under `artifacts/render-parity/` was recorded from the hand-written
 * command (`NOTRECODE_RENDER_BASELINE=1`) before its handler learned `--remote`; the command must still print it, and must
 * print it whether the call runs here or on the server (the second describe).
 *
 * `parityRecorder` cannot record these: `status` boot logs carry a timestamp, `threads send` and `threads steer` print
 * the message seq the call assigned, and a create or import prints the id it made. This recorder masks those (and drops
 * the timestamped boot log lines) instead of failing on them, so every other character is still compared. The remote
 * half of a call that cannot run twice (a send, a steer, an import) is compared against the baseline the local run
 * recorded, like `remote-b2.test.ts` does for its mutations.
 */

const MessageSeq = /^(\d+)\t/mu
const uuid = /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/gu

/**
 * The path as `notre status` printed it: it wraps a value at the terminal's width and aligns the continuation under the
 * value's column, so a scratch root long enough to reach the edge (macOS keeps its temp directories under
 * `/private/var/folders/…`) arrives split over two lines and no plain replace finds it.
 */
const possiblyWrapped = (value: string) =>
  value
    .split('')
    .map(character => `${character.replace(/[.*+?^${}()|[\]\\]/gu, '\\$&')}(?:\n +)?`)
    .join('')

/** The transcript with every value another process assigns replaced by a placeholder. */
const recorded = (text: string, dirs: Scratch, url: string | undefined) =>
  text
    .replaceAll(url ?? '\u0000', '<url>')
    .replace(new RegExp(possiblyWrapped(dirs.root), 'gu'), '<root>')
    // Effect log records (`[05:33:53.704] INFO (#126): …`) are boot diagnostics on stderr, not what the command prints.
    .replace(/^\[\d{2}:\d{2}:\d{2}\.\d{3}\][^\n]*\n/gmu, '')
    .replace(/\(#\d+\)/gu, '(#<n>)')
    .replace(/\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z/gu, '<time>')
    // A JSON document prints its epoch-millisecond fields raw (`"createdAt": 1795668120896`).
    .replace(/\b1\d{12}\b/gu, '<ms>')
    .replace(uuid, '<id>')
    .replace(/"since": "[0-9a-f]+:\d+"/gu, '"since": "<cursor>"')
    .replace(/boot \d+ ms/gu, 'boot <ms> ms')
    // `status` counts the profile's built-ins in its own row: a built-in that lands moved the number, so keep the row's
    // shape and mask the count the same way the boot time is masked.
    .replace(/^( {2}builtins +)\d+/gmu, '$1<n>')
    .replace(MessageSeq, '<seq>\t')
    .replace(/\bmessage seq \d+/gu, 'message seq <n>')

/** Records (`NOTRECODE_RENDER_BASELINE=1`, or a comma-separated list of names) or compares one command's transcript. */
const recorder = (dirs: Scratch, env: Readonly<Record<string, string>> = {}) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem
    const path = yield* Path.Path
    const capture = Option.getOrElse(
      yield* Config.option(Config.String('NOTRECODE_RENDER_BASELINE')).pipe(Effect.orElseSucceed(() => Option.none<string>())),
      () => '',
    )
    const directory = path.resolve(import.meta.dirname, '..', 'artifacts', 'render-parity')
    yield* fs.makeDirectory(directory, { recursive: true })

    const mismatches: Array<string> = []
    const check = (
      name: string,
      args: ReadonlyArray<string>,
      extra: Readonly<Record<string, string>> = {},
      /** Run it on the server: a mutation can be proven once, so its remote run is compared to the recorded baseline. */
      remoteUrl?: string,
    ) =>
      Effect.gen(function* () {
        const result: CliResult = yield* runCliIn({
          home: dirs.home,
          project: dirs.project,
          args: remoteUrl === undefined ? args : [...args, '--remote-url', remoteUrl],
          env: { ...env, ...extra },
        })
        const text = recorded(
          [
            // `--remote-url <url>` is how the call left, not what it did: both sides show one command line.
            `$ notre ${args.map(arg => (/\s/u.test(arg) ? `'${arg}'` : arg)).join(' ')}`,
            result.output,
            result.failure === undefined ? '' : `[exit ${result.exitCode}] ${result.failure.message}\n`,
          ].join('\n'),
          dirs,
          remoteUrl,
        )
        const file = path.join(directory, `${name}.txt`)
        if (capture === '1' || capture.split(',').includes(name)) yield* writeRecording({ file, text })
        else {
          const baseline = yield* fs.readFileString(file)
          if (baseline !== text) mismatches.push(`${name}\n--- baseline\n${baseline}\n--- now\n${text}`)
        }

        return result
      })
    return { check, mismatches }
  })

const Runs = Schema.Array(Schema.Struct({ runId: Schema.String, state: Schema.String, threadId: Schema.NullOr(Schema.String) }))
const JsonArray = Schema.fromJsonString(Runs)

/** A scripted turn that parks on an edit approval: `threads steer` and `threads interrupt` need a run still going. */
const parkedScript = JSON.stringify([
  { text: ['Editing.'], toolCalls: [{ name: 'fs_edit', params: { path: 'notes.txt', edits: [{ old: 'hello', new: 'goodbye' }] } }] },
  { text: ['Done.'] },
])

/** The thread and run of a turn that parked: `chat new` without `--yes` leaves it `waitingApproval`. */
const parkedTurn = (dirs: Scratch, env: Readonly<Record<string, string>>, prompt: string) =>
  Effect.gen(function* () {
    const parked = yield* notre(dirs, ['chat', 'new', prompt], env)
    assert.isFalse(parked.success, `the turn parks on the edit approval: ${parked.output}`)
    const runs = yield* Schema.decodeUnknownEffect(JsonArray)((yield* notre(dirs, ['runs', 'list', '--json', '--state', 'waitingApproval'], env)).stdout)

    const run = runs[0]
    assert.isDefined(run, 'the scripted turn parked on its edit approval')
    return { threadId: run?.threadId ?? '<none>', runId: run?.runId ?? '<none>' }
  })

describe('batch B6a commands print their recorded baseline', () => {
  it.live(
    'status, ops run, tool and the thread commands',
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem
        const dirs = yield* scratch
        yield* dirs.write('notes.txt', 'hello world\n')
        const env = yield* withScript(dirs, parkedScript)
        const parity = yield* recorder(dirs, env)
        const check = parity.check

        yield* check('b6a-status', ['status'])
        const thread = (yield* notre(dirs, ['threads', 'new', 'parity thread'])).stdout.split('\n')[0] ?? '<none>'
        yield* check('b6a-ops-run', ['ops', 'run', 'threads.list'])
        yield* check('b6a-ops-run-missing', ['ops', 'run', 'nope.nothing'])
        yield* check('b6a-ops-run-thread-missing', ['ops', 'run', 'threads.get', '{"thread":"no-such-thread"}'])
        yield* check('b6a-ops-run-invalid', ['ops', 'run', 'threads.get', '{"nope":1}'])
        yield* check('b6a-tool', ['tool', 'threads.list'])
        yield* check('b6a-tool-unexposed', ['tool', 'runs.recover'])

        yield* check('b6a-threads-send', ['threads', 'send', thread, 'hello parity'])
        yield* check('b6a-threads-send-empty', ['threads', 'send', thread, '-'])
        yield* check('b6a-threads-show', ['threads', 'show', thread])
        yield* check('b6a-threads-show-env', ['threads', 'show'], { NOTRE_THREAD_ID: thread })
        yield* check('b6a-threads-show-missing', ['threads', 'show', 'no-such-thread'])
        yield* check('b6a-threads-digest', ['threads', 'digest', thread])

        // The export document `threads import` reads: written by the generated `threads export`, so it is a real one.
        const exported = yield* notre(dirs, ['threads', 'export', thread])
        assert.isTrue(exported.success, exported.output)
        const document = dirs.file('export.json')
        yield* fs.writeFileString(document, exported.stdout)
        yield* check('b6a-threads-import', ['threads', 'import', document])
        yield* fs.writeFileString(dirs.file('broken.json'), '{"format":"nope"}')
        yield* check('b6a-threads-import-invalid', ['threads', 'import', dirs.file('broken.json')])

        // No turn is running on the parity thread: both refusals name what to do instead.
        yield* check('b6a-threads-steer-no-turn', ['threads', 'steer', thread, 'nobody is listening'])
        yield* check('b6a-threads-interrupt-no-turn', ['threads', 'interrupt', thread])

        // A parked turn (an edit waiting for approval) is a run still going: steer reaches it, then interrupt stops it.
        const parked = yield* parkedTurn(dirs, env, 'change the notes')
        yield* check('b6a-threads-steer', ['threads', 'steer', parked.threadId, 'read this before the next call'])
        yield* check('b6a-threads-steer-now', ['threads', 'steer', parked.threadId, '--now', 'stop the step in flight'])
        yield* check('b6a-threads-interrupt', ['threads', 'interrupt', parked.threadId, '--reason', 'parity check'])

        assert.deepStrictEqual(parity.mismatches, [])
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
    // About twenty in-process boots of the full CLI profile and one scripted turn that parks.
    120_000,
  )
})

describe('batch B6a commands print the same text locally and over --remote-url', () => {
  it.live(
    'status, ops run, tool and the thread commands',
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem
        const dirs = yield* scratch
        yield* dirs.write('notes.txt', 'hello world\n')
        // Two parked turns: the local steer and the remote one each need their own run still going.
        const scripted = yield* withScript(dirs, parkedScript)
        // `NOTRECODE_SECRET_ME` is the token the parity server accepts (`server.tokens` names it); the local run of a
        // command that can reach `--remote-url` resolves the same alias.
        const env = { ...scripted, NOTRECODE_SECRET_ME: 'me-token' }
        // Every operation these commands call: a 403 here is a command asking for something this installation would not
        // serve a token, not a parity failure (`agent.steer`/`agent.interrupt` are the UI group, `threads.import` @admin).
        const parity = yield* remoteParity(dirs, { expose: ['@default', '@admin', 'tools.list', 'agent.steer', 'agent.interrupt'], env })
        const check = parity.check
        const recorded = yield* recorder(dirs, env)
        const againstBaseline = recorded.check

        // Reads: the same call must answer the same text on both sides.
        yield* check('b6a-ops-run', ['ops', 'run', 'threads.list'])
        yield* check('b6a-ops-run-thread-missing', ['ops', 'run', 'threads.get', '{"thread":"no-such-thread"}'])
        yield* check('b6a-ops-run-invalid', ['ops', 'run', 'threads.get', '{"nope":1}'])
        yield* check('b6a-tool', ['tool', 'threads.list'])
        yield* check('b6a-tool-unexposed', ['tool', 'runs.recover'])
        // Not parity: a server serves only what `server.expose` allows, so it refuses an id it does not serve (403, `not
        // exposed by this server`) instead of answering `UnknownOperation` the way a local call does. The local text is
        // the recorded baseline above; here only the refusal is asserted.
        const unknown = yield* runCliIn({ home: dirs.home, project: dirs.project, args: ['ops', 'run', 'nope.nothing', '--remote-url', parity.url], env })
        assert.isFalse(unknown.success, unknown.output)
        assert.include(unknown.failure?.message ?? '', 'is not exposed by this server')

        const thread = (yield* notre(dirs, ['threads', 'new', 'parity thread'], env)).stdout.split('\n')[0] ?? '<none>'
        yield* check('b6a-threads-show', ['threads', 'show', thread])
        yield* check('b6a-threads-show-missing', ['threads', 'show', 'no-such-thread'])
        yield* check('b6a-threads-digest', ['threads', 'digest', thread])
        yield* check('b6a-threads-steer-no-turn', ['threads', 'steer', thread, 'nobody is listening'])
        yield* check('b6a-threads-interrupt-no-turn', ['threads', 'interrupt', thread])

        // Mutations run once: each remote run prints the transcript the hand-written command recorded locally.
        yield* againstBaseline('b6a-threads-send', ['threads', 'send', thread, 'hello parity'], {}, parity.url)
        yield* againstBaseline('b6a-threads-send-empty', ['threads', 'send', thread, '-'], {}, parity.url)
        const exported = yield* notre(dirs, ['threads', 'export', thread], env)
        assert.isTrue(exported.success, exported.output)
        yield* fs.writeFileString(dirs.file('export.json'), exported.stdout)
        yield* fs.writeFileString(dirs.file('broken.json'), '{"format":"nope"}')
        yield* againstBaseline('b6a-threads-import', ['threads', 'import', dirs.file('export.json')], {}, parity.url)
        yield* againstBaseline('b6a-threads-import-invalid', ['threads', 'import', dirs.file('broken.json')], {}, parity.url)

        const here = yield* parkedTurn(dirs, env, 'change the notes here')
        yield* againstBaseline('b6a-threads-steer', ['threads', 'steer', here.threadId, 'read this before the next call'], {}, parity.url)
        yield* againstBaseline('b6a-threads-steer-now', ['threads', 'steer', here.threadId, '--now', 'stop the step in flight'], {}, parity.url)
        yield* againstBaseline('b6a-threads-interrupt', ['threads', 'interrupt', here.threadId, '--reason', 'parity check'], {}, parity.url)

        assert.deepStrictEqual(parity.mismatches, [])
        assert.deepStrictEqual(recorded.mismatches, [])

        // `status` cannot compare line for line by design: `--remote` describes the server (its profile, its boot time,
        // its address, the participant its token runs as). The installation facts it shares with the local call must
        // still agree, so a reader of either one sees the same home, database and trust state.
        const local = yield* notre(dirs, ['status'], env)
        const remote = yield* notre(dirs, ['status', '--remote-url', parity.url], env)
        assert.isTrue(remote.success, remote.output)
        // The block names the runtime that answered, so a reader of either one knows which installation it is.
        assert.match(local.stdout, /^ {2}mode +local$/mu)
        assert.match(remote.stdout, /^ {2}mode +server$/mu)
        assert.match(remote.stdout, /^ {2}server +http/mu)
        // The participant is the installation's, not the caller's: both read the same config, so both say `local`.
        assert.match(remote.stdout, /^ {2}who +local \(human\)$/mu)
        // The plugin set is the server's (`watch`, every capability) while everything describing the installation agrees.
        const shared = (text: string) => text.split('\n').filter(line => /^ {2}(home|who|project|approvals|trust) +/u.test(line))
        assert.deepStrictEqual(shared(remote.stdout), shared(local.stdout))
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
    // One `notre serve`, a scripted turn per side and two boots per case (local and `--remote-url`): over 2 s at load 30.
    120_000,
  )
})
