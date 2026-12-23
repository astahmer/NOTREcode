import * as NodeServices from '@effect/platform-node/NodeServices'
import { assert, describe, it } from '@effect/vitest'
import { presentation } from '@notrecode/cli-plugin/presentation'
import { Effect } from 'effect'
import { type CliResult, runCliIn } from '@notrecode/cli-testing'
import { recordOutput } from '@notrecode/cli-testing/recording'
import { scratch } from '@notrecode/cli-testing/scratch'

/**
 * Write a file and stop: the gate holds the turn. Every `notre` command is its own process and reads the script from its
 * start, so the turn `review changes` resumes in that process replays the same two calls (the rewrite is refused for
 * lack of a read receipt) and stops again: the second round.
 */
const modelScript = JSON.stringify([
  { toolCalls: [{ name: 'fs_write', params: { path: 'greeting.txt', content: 'hello\nworld\n' } }] },
  { text: ['Added greeting.txt.'] },
])

describe('notre review / notre envelopes', () => {
  it.live(
    'a gated turn waits for review; comment, request changes, accept; approve an envelope and revoke it',
    () =>
      Effect.gen(function* () {
        const dir = yield* scratch
        yield* dir.writeFile(`${dir.root}/script.json`, modelScript)
        yield* dir.writeFile(
          `${dir.home}/config.json`,
          JSON.stringify({ approvals: { mode: 'auto-edit' }, plugins: { builtin: { reviews: { config: { mode: 'human' } } } } }),
        )
        const env = { NOTRECODE_SCRIPTED_MODEL: `${dir.root}/script.json` }
        const transcript: Array<string> = []
        const notre = (...args: ReadonlyArray<string>) =>
          Effect.tap(runCliIn({ home: dir.home, project: dir.project, args, env }), result =>
            Effect.sync(() =>
              transcript.push(
                `$ notre ${args.map(arg => (/\s/.test(arg) ? `'${arg}'` : arg)).join(' ')}\n${result.output}${result.failure === undefined ? '' : `error: ${result.failure.message}\nhint: ${result.failure.hint}\n`}`,
              ),
            ),
          )

        const turn = yield* notre('-p', 'add a greeting file', '--output-format', 'json')
        assert.include(turn.stdout, 'error_waiting_review', 'the headless result says the run waits for review')

        const pending = yield* notre('review', 'list')
        assert.isTrue(pending.success, pending.output)
        const reviewId = /^(\S+-r1)$/m.exec(pending.stdout)?.[1] ?? ''
        assert.notStrictEqual(reviewId, '')
        const thread = /^\s*thread\s+([0-9a-f-]{36})$/m.exec(pending.stdout)?.[1] ?? ''

        const shown = yield* notre('review', 'show', reviewId)
        assert.include(shown.stdout, 'Added greeting.txt.')
        assert.include(shown.stdout, 'greeting.txt')
        assert.include(shown.stdout, `notre review accept ${reviewId}`)

        const badLine = yield* notre('review', 'comment', reviewId, 'greeting', 'no line')
        assert.isFalse(badLine.success)
        assert.include(badLine.failure?.hint ?? '', 'path:line')
        const commented = yield* notre('review', 'comment', reviewId, 'greeting.txt:1', 'Capitalize it')
        assert.isTrue(commented.success, commented.output)
        const commentId = /^([0-9a-f-]{36})$/m.exec(commented.stdout)?.[1] ?? '<none>'

        const changes = yield* notre('review', 'changes', reviewId, '--text', 'Use title case.')
        assert.isTrue(changes.success, changes.output)
        assert.include(changes.stdout, 'changes-requested')

        const second = yield* notre('review', 'list')
        const secondId = /^(\S+-r2)$/m.exec(second.stdout)?.[1] ?? ''
        assert.notStrictEqual(secondId, '', 'the agent answered and the gate holds the next round')
        const accepted = yield* notre('review', 'accept', secondId)
        assert.isTrue(accepted.success, accepted.output)
        assert.include(accepted.stdout, 'accepted')
        const decided = yield* notre('review', 'list', '--all')
        // Both rounds this session produced, and nothing waits on either of them any more.
        assert.include(decided.stdout, reviewId)
        assert.include(decided.stdout, secondId)
        assert.notInclude(decided.stdout, 'pending')

        const created = yield* notre(
          'envelopes',
          'create',
          '--thread',
          thread,
          '--op',
          'fs.write',
          '--path',
          'src/**',
          '--command',
          'pnpm test*',
          '--for',
          '30 minutes',
        )
        assert.isTrue(created.success, created.output)
        const envelopeId = /^([0-9a-f-]{36})$/m.exec(created.stdout)?.[1] ?? ''
        const noOps = yield* notre('envelopes', 'create', '--thread', thread)
        assert.isFalse(noOps.success)
        const listed = yield* notre('envelopes', 'list')
        assert.include(listed.stdout, envelopeId)
        yield* notre('envelopes', 'show', envelopeId)
        const revoked = yield* notre('envelopes', 'revoke', envelopeId)
        assert.include(revoked.stdout, 'revoked')
        const active = yield* notre('envelopes', 'list')
        assert.include(active.stdout, 'no active envelopes')

        const runId = /^([0-9a-f-]{36})-r1/.exec(reviewId)?.[1] ?? ''
        yield* recordOutput({
          directory: 'apps/cli/artifacts',
          name: 'review',
          command: '# one session: a review gate holds a turn; comment a line, request changes, accept the next round; approve an envelope and revoke it',
          text: transcript.join('\n'),
          replace: [
            [runId, '<run>'],
            [thread, '<thread>'],
            [envelopeId, '<envelope>'],
            [commentId, '<comment>'],
            [dir.root, '<tmp>'],
          ],
        })
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
    // Seven in-process CLI boots with the full capability set (each ~400 ms here).
    20_000,
  )

  it.live(
    'a pending review names what to do next, and an envelope with no call cap says so instead of inventing a limit',
    () =>
      Effect.gen(function* () {
        const dir = yield* scratch
        yield* dir.writeFile(`${dir.root}/script.json`, modelScript)
        yield* dir.writeFile(
          `${dir.home}/config.json`,
          JSON.stringify({ approvals: { mode: 'auto-edit' }, plugins: { builtin: { reviews: { config: { mode: 'human' } } } } }),
        )
        const env = { NOTRECODE_SCRIPTED_MODEL: `${dir.root}/script.json` }
        const notre = (...args: ReadonlyArray<string>) => runCliIn({ home: dir.home, project: dir.project, args, env })
        // The gate holds the turn, so one review waits for a person.
        const turn = yield* notre('-p', 'add a greeting file', '--output-format', 'json')
        assert.include(turn.stdout, 'error_waiting_review')

        const pending = yield* notre('review', 'list')
        assert.isTrue(pending.success, pending.output)
        const reviewId = /^(\S+-r1)$/mu.exec(pending.stdout)?.[1] ?? ''
        assert.notStrictEqual(reviewId, '')
        const thread = /^\s*thread\s+([0-9a-f-]{36})$/mu.exec(pending.stdout)?.[1] ?? ''
        // One review is one block: its id whole on the first line, then the fields a decision needs, one per line.
        assert.deepStrictEqual(
          pending.stdout
            .trimEnd()
            .split('\n')
            .slice(-5)
            .map(line => line.trim().replace(/\s+/gu, ' ')),
          [reviewId, 'status pending, round 1, agent default', 'opened just now', 'changes 1 file, 0 comments', `thread ${thread}`],
        )
        // What is pending is scoped and leads, and the next step is named without a person's decision being taken for them.
        assert.match(pending.stdout, /^1 pending in this project$/mu)
        assert.include(pending.stdout, `notre review show ${reviewId}`)
        assert.include(pending.stdout, `notre review accept ${reviewId}`)
        // The scope follows what was asked for: a thread listing says whose reviews it counted.
        const threaded = yield* notre('review', 'list', '--thread', thread)
        assert.match(threaded.stdout, new RegExp(`^1 pending in thread ${thread}$`, 'mu'))

        /** One envelope's block of `envelopes list`: its id alone on its first line, up to the blank line after it. */
        const envelopeBlockOf = (stdout: string, id: string) =>
          (stdout.split('\n\n').find(block => block.startsWith(id)) ?? '').split('\n').map(line => line.trim().replace(/\s+/gu, ' '))

        // No `--max-calls`: the envelope's cap is unknown, and the block says that rather than printing a bare count.
        const uncapped = yield* notre('envelopes', 'create', '--thread', thread, '--op', 'fs.write', '--for', '30 minutes')
        assert.isTrue(uncapped.success, uncapped.output)
        const uncappedId = /^([0-9a-f-]{36})$/mu.exec(uncapped.stdout)?.[1] ?? ''
        assert.notStrictEqual(uncappedId, '')
        const listed = yield* notre('envelopes', 'list')
        assert.include(envelopeBlockOf(listed.stdout, uncappedId), 'uses 0 uses (no call limit)')
        // A cap the envelope does carry keeps its denominator.
        const capped = yield* notre('envelopes', 'create', '--thread', thread, '--op', 'fs.write', '--for', '30 minutes', '--max-calls', '3')
        assert.isTrue(capped.success, capped.output)
        const cappedId = /^([0-9a-f-]{36})$/mu.exec(capped.stdout)?.[1] ?? ''
        const cappedList = yield* notre('envelopes', 'list')
        assert.include(envelopeBlockOf(cappedList.stdout, cappedId), 'uses 0 of 3 calls')
        // `--json` keeps the machine shape: the review list is still the operation's array.
        const json = yield* notre('review', 'list', '--json')
        assert.isTrue(json.success, json.output)
        // SAFETY: `review list --json` prints `reviews.list`'s own `ReviewSummary[]`.
        const rows = JSON.parse(json.stdout) as ReadonlyArray<{ id: string; status: string }>
        assert.isTrue(rows.some(row => row.id === reviewId && row.status === 'pending'))
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
    // Eight in-process CLI boots with the full capability set: the gate, two lists, three envelopes and one JSON read.
    30_000,
  )

  it.live(
    'a review and an envelope read as a block that fits 80 cells, and approvals and agent tools answer in words',
    () =>
      Effect.gen(function* () {
        const dir = yield* scratch
        yield* dir.writeFile(`${dir.root}/script.json`, modelScript)
        yield* dir.writeFile(
          `${dir.home}/config.json`,
          JSON.stringify({ approvals: { mode: 'auto-edit' }, plugins: { builtin: { reviews: { config: { mode: 'human' } } } } }),
        )
        const env = { NOTRECODE_SCRIPTED_MODEL: `${dir.root}/script.json` }
        const notre = (...args: ReadonlyArray<string>) => runCliIn({ home: dir.home, project: dir.project, args, env })
        // The gate holds the turn, so one review waits for a person.
        const turn = yield* notre('-p', 'add a greeting file', '--output-format', 'json')
        assert.include(turn.stdout, 'error_waiting_review')
        const thread = /"threadId":"([0-9a-f-]{36})"/u.exec(turn.stdout)?.[1] ?? ''
        assert.notStrictEqual(thread, '')

        /**
         * 80 columns is what a pipe, a CI log and a phone terminal are readable at, and a human rendering never goes
         * past it: a row is a block (an id alone, then its fields) or it wraps, never a line the terminal cuts.
         */
        const fits = (result: CliResult, what: string) => {
          assert.isTrue(result.success, result.output)
          for (const line of result.stdout.trimEnd().split('\n')) assert.isAtMost(presentation.cellWidth(line), 80, `${what}: ${line}`)
          assert.notInclude(result.stdout, '\t', `${what} aligns with spaces, never a tab`)
        }

        const pending = yield* notre('review', 'list')
        fits(pending, 'review list')
        const reviewId = /^(\S+-r1)$/m.exec(pending.stdout)?.[1] ?? ''
        assert.notStrictEqual(reviewId, '', 'the review id stands whole on its own line')
        assert.match(reviewId, /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}-r1$/u, 'a whole id, not a cut one')
        // A person reads how long it has waited, not a stamp.
        assert.match(pending.stdout, /^\s*opened\s+(just now|\d+[mhd] ago|\w{3} \d+)$/mu)
        assert.notMatch(pending.stdout, /\d{4}-\d\d-\d\dT\d\d:\d\d/u, 'no ISO stamp in the human listing')
        assert.include(pending.stdout, '1 pending in this project')
        assert.include(pending.stdout, `notre review show ${reviewId}`)
        assert.include(pending.stdout, `notre review accept ${reviewId}`)
        assert.include(pending.stdout, `notre review changes ${reviewId} --text`)
        // One review is one file of text, one row: no grammar a machine wrote (`1 files`).
        assert.include(pending.stdout, '1 file,')
        assert.notInclude(pending.stdout, '1 files')

        const shown = yield* notre('review', 'show', reviewId)
        fits(shown, 'review show')
        assert.include(shown.stdout, `notre review accept ${reviewId}`)

        const created = yield* notre('envelopes', 'create', '--thread', thread, '--op', 'fs.write', '--for', '30 minutes')
        fits(created, 'envelopes create')
        const envelopeId = /^([0-9a-f-]{36})$/m.exec(created.stdout)?.[1] ?? ''
        assert.match(envelopeId, /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/u, 'the envelope id stands whole on its own line')
        const listed = yield* notre('envelopes', 'list')
        fits(listed, 'envelopes list')
        assert.include(listed.stdout, envelopeId)
        assert.include(listed.stdout, '0 uses (no call limit)')
        assert.include(listed.stdout, `thread ${thread}`)
        const envelopeShown = yield* notre('envelopes', 'show', envelopeId)
        fits(envelopeShown, 'envelopes show')
        assert.include(envelopeShown.stdout, 'approved by')
        const revoked = yield* notre('envelopes', 'revoke', envelopeId)
        fits(revoked, 'envelopes revoke')
        assert.include(revoked.stdout, 'revoked')
        const noneActive = yield* notre('envelopes', 'list')
        assert.include(noneActive.stdout, 'no active envelopes')
        assert.include(noneActive.stdout, 'next: notre envelopes list --all')

        // Every other thread command takes the thread positionally: approvals and the context read do too.
        const mode = yield* notre('approvals', 'get-mode', thread)
        fits(mode, 'approvals get-mode')
        assert.include(mode.stdout, 'auto-edit')
        // The tool set reads as the two lists a person asks about, with their counts, not as pretty JSON.
        const tools = yield* notre('agent', 'tools')
        fits(tools, 'agent tools')
        assert.notInclude(tools.stdout, '"alwaysLoaded"')
        assert.match(tools.stdout, /^ALWAYS LOADED \(\d+\)$/mu)
        assert.match(tools.stdout, /^DEFERRED \(search with tools\.search\)/mu)
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
    // Six in-process CLI boots with the full capability set: the gate, the reviews, three envelopes, approvals and tools.
    30_000,
  )
})
