import * as NodeServices from '@effect/platform-node/NodeServices'
import { assert, describe, it } from '@effect/vitest'
import { Effect, FileSystem } from 'effect'
import { scratch, withScript } from '@notrecode/cli-testing/scratch'
import { firstId, notre, parityRecorder } from './parity.ts'

/** Parity of the retired trigger, review, envelope, trust, MCP and thread message commands, beside `render-parity.test.ts`. */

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

describe('the second wave of retired commands prints what the hand-written ones printed', () => {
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
        yield* check('triggers-fire-dry', ['triggers', 'run-now', trigger, '--dry-run', '--data', '{"ref":"main"}'])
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
