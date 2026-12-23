import { assert } from '@effect/vitest'
import { Effect, FileSystem, Path, Schema } from 'effect'
import type { CliResult } from '@notrecode/cli-testing'
import type { Scratch } from '@notrecode/cli-testing/scratch'
import { notre, remoteParity } from './parity.ts'

const gatedTurn = JSON.stringify([
  { toolCalls: [{ name: 'fs_write', params: { path: 'greeting.txt', content: 'hello\nworld\n' } }] },
  { text: ['Added greeting.txt.'] },
])

/** One counted model call: the budgets cases need spend to report. */
const countedTurn = JSON.stringify([{ text: ['Counted.'], usage: { inputTokens: 40, outputTokens: 10 } }])

const skill = `---
name: parity-skill
description: A skill the remote parity test reads.
---

Say hello.
`

interface Seeded {
  readonly dirs: Scratch
  readonly env: Readonly<Record<string, string>>
  readonly thread: string
  readonly reviewThread: string
  readonly trigger: string
}

/**
 * The state every case reads: a project skill, a review waiting for a decision, one budget with spend and one to remove,
 * an approval envelope and a trigger to delete. Each `notre` call is its own process, so the scripted model is passed per
 * call (the gate needs the writing script, the budget spend needs the counted one).
 */
export const seed = (dirs: Scratch): Effect.Effect<Seeded, unknown, FileSystem.FileSystem | Path.Path> =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem
    const path = yield* Path.Path
    const gated = path.join(dirs.root, 'gated.json')
    const counted = path.join(dirs.root, 'counted.json')
    yield* fs.writeFileString(gated, gatedTurn)
    yield* fs.writeFileString(counted, countedTurn)
    yield* fs.makeDirectory(path.join(dirs.project, '.agents', 'skills', 'parity-skill'), { recursive: true })
    yield* fs.writeFileString(path.join(dirs.project, '.agents', 'skills', 'parity-skill', 'SKILL.md'), skill)
    yield* fs.writeFileString(path.join(dirs.project, '.agents', 'skills', 'parity-skill', 'notes.md'), 'Extra notes.\n')
    yield* fs.writeFileString(
      path.join(dirs.home, 'config.json'),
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

    // The gate first: a budget defined before it would hold the turn instead of the review plugin.
    const parked = yield* notre(dirs, ['-p', 'add a greeting file', '--output-format', 'json'], { NOTRECODE_SCRIPTED_MODEL: gated })
    assert.include(parked.stdout, 'error_waiting_review', parked.output)
    const created = yield* notre(dirs, ['threads', 'new', 'budgets and envelopes'])
    assert.isTrue(created.success, created.output)
    const thread = created.stdout.split('\n')[0] ?? ''

    // Two budgets: one keeps its spend (override grants against it), one is deleted.
    const set = (id: string, limit: string) =>
      notre(dirs, ['budgets', 'set', id, '--scope', 'installation', '--metric', 'calls', '--window', 'total', '--limit', limit])
    assert.isTrue((yield* set('counted', '5')).success)
    assert.isTrue((yield* set('temp', '7')).success)
    const countedRun = yield* notre(dirs, ['chat', 'new', 'count the files'], { NOTRECODE_SCRIPTED_MODEL: counted })
    assert.isTrue(countedRun.success, countedRun.output)

    // `--json` reads the same array the block list renders: the seed takes the last review's thread without parsing an
    // aligned block, whose padding moves with the terminal.
    const pending = yield* notre(dirs, ['review', 'list', '--json'])
    assert.isTrue(pending.success, pending.output)
    // `review list --json` prints `reviews.list`'s own `ReviewSummary[]`: decoded, not asserted into a shape.
    const reviewThread =
      Schema.decodeUnknownSync(Schema.fromJsonString(Schema.Array(Schema.Struct({ threadId: Schema.String }))))(pending.stdout).at(-1)?.threadId ?? ''
    assert.notStrictEqual(reviewThread, '', 'the thread the `--thread` cases read')
    const envelope = yield* notre(dirs, ['envelopes', 'create', '--thread', thread, '--op', 'fs.write', '--path', 'src/**', '--max-calls', '3'])
    assert.isTrue(envelope.success, envelope.output)
    const woken = yield* notre(dirs, ['wake', thread, 'on', 'timer', '30m', '--message', 'Check the deploy.'])

    assert.isTrue(woken.success, woken.output)
    const trigger = /(trg_\w+)/u.exec(woken.stdout)?.[1] ?? ''
    assert.notStrictEqual(trigger, '', 'the trigger the remove cases delete')
    return { dirs, env: {}, thread, reviewThread, trigger }
  })

const tokenEnv = { NOTRECODE_SECRET_ME: 'me-token' }

/**
 * `remoteParity.check` runs a command locally and then with `--remote-url`, so a command that consumes the thing it names
 * needs its state rebuilt between the two runs: `localArgs` and `remoteArgs` name what each side deletes, and the id
 * (`trg_…`) is a placeholder in both transcripts.
 */
export const consumed = (options: {
  readonly parity: Effect.Success<ReturnType<typeof remoteParity>>
  readonly dirs: Scratch
  readonly name: string
  readonly localArgs: ReadonlyArray<string>
  readonly remoteArgs: ReadonlyArray<string>
  readonly again: Effect.Effect<void, unknown>
}) =>
  Effect.gen(function* () {
    const transcript = (args: ReadonlyArray<string>, result: CliResult) =>
      [`$ notre ${args.join(' ')}`, result.output, result.failure === undefined ? '' : `[exit ${result.exitCode}] ${result.failure.message}\n`]
        .join('\n')
        .replaceAll(options.parity.url, '<url>')
        .replaceAll(options.dirs.root, '<root>')
        .replaceAll(options.dirs.home, '<home>')
        .replaceAll(options.dirs.project, '<project>')
        .replace(/trg_[0-9A-Za-z_-]+/gu, '<trg>')
    const local = yield* notre(options.dirs, options.localArgs, tokenEnv)
    yield* options.again
    const remote = yield* notre(options.dirs, [...options.remoteArgs, '--remote-url', options.parity.url], tokenEnv)
    const [here, there] = [transcript(options.localArgs, local), transcript(options.remoteArgs, remote)]
    if (here !== there) options.parity.mismatches.push(`${options.name}\n--- local\n${here}\n--- remote\n${there}`)
  })
