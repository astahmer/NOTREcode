import * as NodeServices from '@effect/platform-node/NodeServices'
import { assert, describe, it } from '@effect/vitest'
import { Config, Effect, FileSystem, Option, Path, Schema } from 'effect'
import { writeFixtureHome } from '../../../plugins/sessions/test/fixtures.ts'
import { scratch, withScript } from '@notrecode/cli-testing/scratch'
import { firstId, notre, parityRecorder } from './parity.ts'
import { writeRecording } from '@notrecode/cli-testing/scrub'

/**
 * Parity of the commands whose hand-written renderer moved into an exposure `render` spec (P-9). Each baseline under
 * `artifacts/render-parity/` was recorded from the hand-written command before it was deleted
 * (`NOTRECODE_RENDER_BASELINE=1`); the generated command that replaced it must print the same text, stdout and stderr in
 * order. Homes, projects, timestamps and thread ids are placeholders.
 */
const cases: ReadonlyArray<{ readonly name: string; readonly args: ReadonlyArray<string> }> = [
  { name: 'models-list', args: ['models', 'list'] },
  { name: 'models-list-provider', args: ['models', 'list', '--provider', 'nobody'] },
  { name: 'agents-list', args: ['agents', 'list'] },
  { name: 'runs-kinds', args: ['runs', 'kinds'] },
  { name: 'skills-list', args: ['skills', 'list'] },
  { name: 'skills-list-query', args: ['skills', 'list', 'parity'] },
  { name: 'memory-search', args: ['memory', 'search', 'parity'] },
  { name: 'memory-search-none', args: ['memory', 'search', 'zzzunmatched'] },
  { name: 'workspaces-list', args: ['workspaces', 'list'] },
  { name: 'sessions-sources', args: ['sessions', 'sources'] },
  { name: 'sessions-index', args: ['sessions', 'index'] },
  { name: 'sessions-search', args: ['sessions', 'search', 'login cookie'] },
  { name: 'sessions-search-none', args: ['sessions', 'search', 'zzzunmatched'] },
  { name: 'sessions-show', args: ['sessions', 'show', 'claude:claude-1', '--limit', '2'] },
  { name: 'sessions-import', args: ['sessions', 'import', 'codex:codex-1'] },
]

const skill = `---
name: parity-skill
description: A skill the render parity test lists.
---

Say hello.
`

describe('generated commands render like the hand-written ones they replaced', () => {
  it.live(
    'every migrated command prints its recorded baseline',
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem
        const path = yield* Path.Path
        const dirs = yield* scratch
        yield* writeFixtureHome(dirs.home)
        yield* fs.makeDirectory(path.join(dirs.project, '.agents', 'skills', 'parity-skill'), { recursive: true })
        yield* fs.writeFileString(path.join(dirs.project, '.agents', 'skills', 'parity-skill', 'SKILL.md'), skill)
        const eachNotre = (args: ReadonlyArray<string>) => notre(dirs, args)
        const noted = yield* eachNotre(['memory', 'note', 'parity note for the render test', '--tags', 'render,parity'])
        assert.isTrue(noted.success, noted.output)
        for (const source of ['claude', 'codex', 'opencode', 'pi']) assert.isTrue((yield* eachNotre(['sessions', 'enable', source])).success)

        const capture = Option.getOrUndefined(yield* Config.option(Config.String('NOTRECODE_RENDER_BASELINE')))
        const directory = path.resolve(import.meta.dirname, '..', 'artifacts', 'render-parity')
        yield* fs.makeDirectory(directory, { recursive: true })
        const mismatches: Array<string> = []
        for (const each of cases) {
          const result = yield* eachNotre(each.args)
          const threadId = /as thread (\S+):/u.exec(result.stdout)?.[1]
          const text = [
            `$ notre ${each.args.map(arg => (/\s/u.test(arg) ? `'${arg}'` : arg)).join(' ')}`,
            result.output
              .replaceAll(dirs.home, '<home>')
              .replaceAll(dirs.project, '<project>')
              .replaceAll(threadId ?? '\u0000', '<thread>')
              .replace(/\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z/gu, '<time>')
              .replace(/n:[0-9a-z-]{6,}/gu, 'n:<note>')
              .replace(/^\d\.\d{3}\t/gmu, '<score>\t'),
            result.failure === undefined ? '' : `[exit ${result.exitCode}] ${result.failure.message}\n`,
          ].join('\n')
          const file = path.join(directory, `${each.name}.txt`)
          if (capture === '1') {
            yield* writeRecording({ file, text })
            continue
          }
          const baseline = yield* fs.readFileString(file)
          if (baseline !== text) mismatches.push(`${each.name}\n--- baseline\n${baseline}\n--- now\n${text}`)
        }
        assert.deepStrictEqual(mismatches, [])
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
    // About twenty in-process boots of the full CLI profile, each opening the fixture home's SQLite file.
    60_000,
  )
})

/**
 * The review of `round` waiting for a decision, read out of `notre review list`'s blocks: the id alone on the block's first
 * line, the thread under it, and the status line that says which round it is.
 */
const pendingReview = (output: string, round: number) => {
  for (const block of output.split('\n\n')) {
    const id = /^(\S+-r\d+)$/mu.exec(block)?.[1]
    const thread = /^\s+thread\s+(\S+)$/mu.exec(block)?.[1]
    const status = /^\s+status\s+(.*)$/mu.exec(block)?.[1]
    if (id === undefined || thread === undefined || status?.startsWith(`pending, round ${round},`) !== true) continue
    return { id, thread: firstId(thread) }
  }
  return { id: '<none>', thread: '<none>' }
}

/** The id alone on the first line of a block, which is how `envelopes create` names what it made. */
const firstLine = (output: string): string => output.split('\n')[0] ?? ''

/** Read a file, then edit it: a turn that parks on the edit's approval unless `--yes`. */
const editScript = JSON.stringify([
  { text: ['Reading.'], toolCalls: [{ name: 'fs_read', params: { path: 'notes.txt' } }] },
  { toolCalls: [{ name: 'fs_edit', params: { path: 'notes.txt', edits: [{ old: 'hello', new: 'goodbye' }] } }] },
  { text: ['Done.'] },
])

describe('the second wave of retired commands prints what the hand-written ones printed', () => {
  it.live(
    'threads, runs, checkpoints, agents, trust, code, mcp, watchtower and workspaces',
    () =>
      Effect.gen(function* () {
        const dirs = yield* scratch
        yield* dirs.write('notes.txt', 'hello world\n')
        yield* dirs.write('readme.txt', 'plain text\n')
        const env = yield* withScript(dirs, editScript)
        const parity = yield* parityRecorder(dirs, env)
        const check = parity.check
        // `processes list` and `ps` below start this home's supervisor: stop it before the temporary home goes away.
        yield* Effect.addFinalizer(() => Effect.ignore(notre(dirs, ['ops', 'run', 'processes.shutdown', '{"confirm":true}'])))

        yield* check('threads-list-empty', ['threads', 'list'])
        const created = yield* notre(dirs, ['threads', 'new', 'parity thread'])
        const thread = created.stdout.split('\n')[0] ?? ''
        yield* check('threads-rename', ['threads', 'rename', thread, 'renamed parity thread'])
        yield* check('threads-search', ['threads', 'search', 'turn'])
        yield* check('threads-search-none', ['threads', 'search', 'zzzunmatched'])
        yield* check('threads-fork', ['threads', 'fork', thread])
        yield* check('threads-export', ['threads', 'export', thread])
        yield* check('threads-archive', ['threads', 'archive', thread])
        yield* check('threads-list', ['threads', 'list'])
        yield* check('threads-list-all', ['threads', 'list', '--all', '--limit', '1'])
        yield* check('threads-unarchive-env', ['threads', 'unarchive'], { NOTRE_THREAD_ID: thread })
        yield* check('threads-archive-missing', ['threads', 'archive', 'no-such-thread'])

        const done = yield* notre(dirs, ['chat', 'new', 'rename hello', '--yes', '--json'], env)
        assert.isTrue(done.success, done.output)
        const turn = Schema.decodeUnknownSync(Schema.fromJsonString(Schema.Struct({ threadId: Schema.String, runId: Schema.String })))(done.stdout)
        yield* dirs.write('notes.txt', 'hello world\n')
        const parked = yield* notre(dirs, ['chat', 'new', 'rename hello again'], env)
        assert.isFalse(parked.success, parked.output)
        const runs = Schema.decodeUnknownSync(
          Schema.fromJsonString(Schema.Array(Schema.Struct({ runId: Schema.String, state: Schema.String, threadId: Schema.NullOr(Schema.String) }))),
        )((yield* notre(dirs, ['runs', 'list', '--json'])).stdout)
        const waitingRun = runs.find(run => run.state === 'waitingApproval')
        const waiting = waitingRun?.runId ?? '<none>'

        // Not parity: `runs list` switched to the `runs.list` Table every channel draws (recorded after the switch).
        yield* check('runs-list', ['runs', 'list'])
        yield* check('runs-list-waiting', ['runs', 'list', '--state', 'waitingApproval', '--thread', waitingRun?.threadId ?? '<none>'])
        yield* check('runs-list-none', ['runs', 'list', '--kind', 'nope'])
        // Not parity: `runs show` prints the `runs.get` Text report every channel draws now (recorded after the switch).
        yield* check('runs-show', ['runs', 'show', turn.runId])
        yield* check('runs-show-env', ['runs', 'show'], { NOTRE_RUN_ID: turn.runId })
        yield* check('runs-pause', ['runs', 'pause', waiting])
        yield* check('runs-reject', ['runs', 'reject', waiting, '--reason', 'not now'])
        // Not parity: `runs approve` shows the call it binds to and asks first, so a pipe without --yes is refused (multiplayer M6).
        yield* check('runs-approve-answered', ['runs', 'approve', waiting])
        yield* check('runs-retry', ['runs', 'retry', waiting])
        yield* check('runs-cancel', ['runs', 'cancel', waiting])
        yield* check('runs-resume-cancelled', ['runs', 'resume', waiting])
        yield* check('runs-show-missing', ['runs', 'show', 'no-such-run'])

        const listed = yield* notre(dirs, ['checkpoints', 'list', turn.threadId, '--json'])
        const checkpoint = Schema.decodeUnknownSync(Schema.fromJsonString(Schema.Array(Schema.Struct({ id: Schema.String }))))(listed.stdout)[0]?.id ?? '<none>'
        yield* check('checkpoints-list', ['checkpoints', 'list', turn.threadId])
        yield* check('checkpoints-list-env', ['checkpoints', 'list'], { NOTRE_THREAD_ID: thread })
        // The baseline starts from a checkpoint id flag: the thread is the command's positional now, so `since` can
        // resolve the same way (`notre checkpoints diff <thread> --since-message <id>`).
        yield* check('checkpoints-diff', ['checkpoints', 'diff', '--checkpoint', checkpoint])

        yield* check('agents-show', ['agents', 'show', 'default'])
        yield* check('agents-show-missing', ['agents', 'show', 'nobody'])
        yield* check('trust-status', ['trust', 'status'])
        yield* check('code-diagnostics', ['code', 'diagnostics', 'readme.txt'])
        yield* check('mcp-list', ['mcp', 'list'])
        yield* check('mcp-refresh', ['mcp', 'refresh'])
        yield* check('watchtower-diff', ['watchtower', 'diff'])
        yield* check('workspaces-path-missing', ['workspaces', 'path', turn.threadId])
        yield* check('workspaces-status-missing', ['workspaces', 'status', turn.threadId])
        yield* check('processes-list', ['processes', 'list'])
        yield* check('ps', ['ps'])
        yield* check('processes-stop-missing', ['processes', 'stop', 'nothing'])
        assert.deepStrictEqual(parity.mismatches, [])
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
    // About forty in-process boots of the full CLI profile and two scripted turns.
    120_000,
  )

  it.live(
    'triggers, reviews and envelopes',
    () =>
      Effect.gen(function* () {
        const dirs = yield* scratch
        const env = yield* withScript(dirs, [
          { toolCalls: [{ name: 'fs_write', params: { path: 'greeting.txt', content: 'hello\nworld\n' } }] },
          { text: ['Added greeting.txt.'] },
        ])
        yield* dirs.writeFile(
          `${dirs.home}/config.json`,
          JSON.stringify({
            approvals: { mode: 'auto-edit' },
            plugins: {
              builtin: {
                reviews: { config: { mode: 'human' } },
                // Use for new threads: the thread the wake names takes its route from it, here and over --remote-url alike.
                'agent-loop': { config: { modelRoute: { model: 'scripted/default', account: null, effort: null } } },
              },
            },
          }),
        )
        const parity = yield* parityRecorder(dirs, env)
        const check = parity.check

        yield* check('triggers-list-empty', ['triggers', 'list'])
        yield* check('triggers-sources', ['triggers', 'sources'])
        const thread = (yield* notre(dirs, ['threads', 'new', 'deploy watch'], env)).stdout.split('\n')[0] ?? ''
        const timer = yield* notre(dirs, ['wake', thread, 'on', 'timer', '30m', '--message', 'Check the deploy.'], env)
        const trigger = /(trg_\w+)/u.exec(timer.stdout)?.[1] ?? '<none>'
        yield* check('triggers-list', ['triggers', 'list'])
        yield* check('triggers-list-thread', ['triggers', 'list', '--thread', thread, '--enabled'])
        yield* check('triggers-show', ['triggers', 'show', trigger])
        yield* check('triggers-disable', ['triggers', 'disable', trigger])
        yield* check('triggers-enable', ['triggers', 'enable', trigger])
        yield* check('triggers-fire-dry', ['triggers', 'fire', trigger, '--dry-run', '--data', '{"ref":"main"}'])
        yield* check('triggers-history', ['triggers', 'history', trigger])
        yield* check('triggers-history-all', ['triggers', 'history', '--limit', '5'])
        yield* check('triggers-show-missing', ['triggers', 'show', 'trg_missing'])

        const turn = yield* notre(dirs, ['-p', 'add a greeting file', '--output-format', 'json'], env)
        assert.include(turn.stdout, 'error_waiting_review')
        const listed = pendingReview((yield* notre(dirs, ['review', 'list'], env)).stdout, 1)
        const review = listed.id
        const reviewThread = listed.thread
        yield* check('review-show', ['review', 'show', review])
        yield* notre(dirs, ['review', 'comment', review, 'greeting.txt:1', 'Capitalize it'], env)
        yield* check('review-show-commented', ['review', 'show', review])
        yield* check('review-changes', ['review', 'changes', review, '--text', 'Use title case.'])
        const second = pendingReview((yield* notre(dirs, ['review', 'list'], env)).stdout, 2).id
        yield* check('review-accept', ['review', 'accept', second])
        yield* check('review-show-accepted', ['review', 'show', second])
        yield* check('review-reject-decided', ['review', 'reject', second, '--reason', 'too late'])
        yield* check('review-show-missing', ['review', 'show', 'no-such-review'])

        const envelope = yield* notre(dirs, ['envelopes', 'create', '--thread', reviewThread, '--op', 'fs.write', '--path', 'src/**', '--max-calls', '3'], env)
        const envelopeId = firstLine(envelope.stdout)
        yield* check('envelopes-show', ['envelopes', 'show', envelopeId])
        yield* check('envelopes-revoke', ['envelopes', 'revoke', envelopeId])
        yield* check('envelopes-show-revoked', ['envelopes', 'show', envelopeId])
        assert.deepStrictEqual(parity.mismatches, [])
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
    // Some twenty-five in-process boots of the full CLI profile and two scripted gated turns.
    120_000,
  )

  it.live(
    'third wave: trust revoke and mcp remove print the same once confirmed, and refuse without --yes',
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem
        const dirs = yield* scratch
        yield* fs.makeDirectory(`${dirs.project}/.notrecode`, { recursive: true })
        yield* dirs.write('.notrecode/config.json', '{}')
        const parity = yield* parityRecorder(dirs)
        const check = parity.check

        const granted = yield* notre(dirs, ['trust', '--yes'])
        assert.isTrue(granted.success, granted.output)
        // New with the generated command (destructive): nobody can be asked here, so it refuses and nothing changes.
        yield* check('trust-revoke-unconfirmed', ['trust', 'revoke'])
        yield* check('trust-revoke', ['trust', 'revoke', '--yes'])
        yield* check('trust-revoke-untrusted', ['trust', 'revoke', '--yes'])
        yield* check('trust-revoke-default', ['trust', 'revoke', '--yes'], { NOTRECODE_TRUST_ALL: '1' })

        // Port 9 (discard) refuses connections on loopback, so the add fails to connect at once and is still stored.
        const added = yield* notre(dirs, ['mcp', 'add', 'offline', '--url', 'http://127.0.0.1:9/mcp'])
        assert.isTrue(added.success, added.output)
        yield* check('mcp-remove-unconfirmed', ['mcp', 'remove', 'offline'])
        yield* check('mcp-remove', ['mcp', 'remove', 'offline', '--yes'])
        yield* check('mcp-remove-missing', ['mcp', 'remove', 'offline', '--yes'])
        assert.deepStrictEqual(parity.mismatches, [])
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
    // Some ten in-process boots of the core CLI profile.
    30_000,
  )

  it.live(
    'the threads commands the plugins now own print what the hand-written ones printed',
    () =>
      Effect.gen(function* () {
        const dirs = yield* scratch
        const parity = yield* parityRecorder(dirs)
        const check = parity.check

        const created = yield* check('threads-new', ['threads', 'new', 'parity thread'])
        const thread = created.stdout.split('\n')[0] ?? ''
        yield* check('threads-show-empty', ['threads', 'show', thread])
        yield* check('threads-send', ['threads', 'send', thread, 'hello parity'])
        yield* check('threads-send-second', ['threads', 'send', thread, 'second message'])
        yield* check('threads-send-empty', ['threads', 'send', thread, '-'])
        yield* check('threads-show', ['threads', 'show', thread])
        yield* check('threads-show-env', ['threads', 'show'], { NOTRE_THREAD_ID: thread })
        yield* check('threads-show-missing', ['threads', 'show', 'no-such-thread'])
        yield* check('threads-messages', ['threads', 'messages', thread, '--limit', '1'])
        yield* check('threads-messages-missing', ['threads', 'messages', 'no-such-thread'])
        yield* check('threads-digest', ['threads', 'digest', thread])

        const exported = yield* notre(dirs, ['threads', 'export', thread])
        assert.isTrue(exported.success, exported.output)
        yield* dirs.write('export.json', exported.stdout)
        yield* check('threads-import', ['threads', 'import', dirs.file('export.json')])
        yield* dirs.write('broken.json', '{"format":"nope"}\n')
        yield* check('threads-import-invalid', ['threads', 'import', dirs.file('broken.json')])

        // Federation is not set up in a fresh home, so this is the refusal, printed where it always was. Its plugin is off by
        // default since d01f656f, and the refusal is the plugin's own: turn the plugin on, leave federation unconfigured.
        const enabled = yield* notre(dirs, ['plugins', 'enable', 'federation'])
        assert.isTrue(enabled.success, enabled.output)
        yield* check('threads-remote-list', ['threads', 'remote', 'list'])
        assert.deepStrictEqual(parity.mismatches, [])
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
    // About fifteen in-process boots of the core CLI profile.
    60_000,
  )
})
