import { assert } from '@effect/vitest'
import { Effect, FileSystem, Path, Schema } from 'effect'
import type { CliResult } from '@notrecode/cli-testing'
import type { Scratch } from '@notrecode/cli-testing/scratch'
import { notre } from './parity.ts'

/** A gated turn: write a file and stop, so the review plugin holds it for a decision (`review comment` needs one). */
const gatedTurn = JSON.stringify([
  { toolCalls: [{ name: 'fs_write', params: { path: 'greeting.txt', content: 'hello\nworld\n' } }] },
  { text: ['Added greeting.txt.'] },
])

export const InboxItems = Schema.fromJsonString(
  Schema.Struct({ items: Schema.Array(Schema.Struct({ id: Schema.String, title: Schema.String, status: Schema.String })) }),
)

/** One deterministic unread inbox row for the calling participant (`me`: the home's and the server token's). */
export const notify = (dirs: Scratch) =>
  notre(dirs, [
    'ops',
    'run',
    'notifications.send',
    JSON.stringify({ participant: { id: 'me', kind: 'human', installation: null }, title: 'Build done', body: 'All green' }),
  ])

const PendingReviews = Schema.fromJsonString(Schema.Array(Schema.Struct({ id: Schema.String, status: Schema.String })))

export interface Seeded {
  readonly dirs: Scratch
  readonly thread: string
  readonly review: string
  /** The one unread inbox row `notifications.send` recorded in the seeding. */
  readonly inboxId: string
}

/**
 * The state every case reads: an untrusted project with its own `.notrecode/` config, one review waiting for a decision,
 * a thread to wake, and one unread inbox row. Every `notre` call is its own process, so the scripted model is passed per call.
 */
export const seed = (dirs: Scratch): Effect.Effect<Seeded, unknown, FileSystem.FileSystem | Path.Path> =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem
    const path = yield* Path.Path
    yield* fs.makeDirectory(path.join(dirs.project, '.notrecode'), { recursive: true })
    yield* fs.writeFileString(path.join(dirs.project, '.notrecode', 'config.json'), '{}')
    // The inbox is per participant, and a `--remote-url` call runs as the server token's participant (`me`, see
    // `parity.ts`): this home is the same person, so both sides read the same rows.
    yield* fs.writeFileString(
      path.join(dirs.home, 'config.json'),
      JSON.stringify({
        participant: { id: 'me', kind: 'human' },
        approvals: { mode: 'auto-edit' },
        plugins: {
          builtin: {
            federation: { enabled: true, config: { publicUrl: 'http://127.0.0.1:7340' } },
            reviews: { config: { mode: 'human' } },
          },
        },
      }),
    )
    const gated = path.join(dirs.root, 'gated.json')
    yield* fs.writeFileString(gated, gatedTurn)
    const parked = yield* notre(dirs, ['-p', 'add a greeting file', '--output-format', 'json'], { NOTRECODE_SCRIPTED_MODEL: gated })
    assert.include(parked.stdout, 'error_waiting_review', parked.output)
    // `--json` reads the same array the block list renders, without parsing an aligned block whose padding moves.
    const reviews = Schema.decodeUnknownSync(PendingReviews)((yield* notre(dirs, ['review', 'list', '--json'])).stdout)
    const review = reviews.find(each => each.status === 'pending')?.id ?? '<none>'
    const created = yield* notre(dirs, ['threads', 'new', 'wake the deploy'])
    assert.isTrue(created.success, created.output)
    const thread = created.stdout.split('\n')[0] ?? ''
    // The thread runs on its own route, so its wake is created; a thread with none is refused here and over --remote-url alike.
    const routed = yield* notre(dirs, ['config', 'set', 'agent-loop.modelRoute', scriptedRoute, '--thread', thread])
    assert.isTrue(routed.success, routed.output)
    const notified = yield* notify(dirs)
    assert.isTrue(notified.success, notified.output)
    const listed = Schema.decodeUnknownSync(InboxItems)((yield* notre(dirs, ['inbox', '--json'])).stdout)

    const inboxId = listed.items[0]?.id ?? '<none>'
    return { dirs, thread, review, inboxId }
  })

const scriptedRoute = JSON.stringify({ model: 'scripted/default', account: null, effort: null })

export const tokenEnv = { NOTRECODE_SECRET_ME: 'me-token' }

/** The placeholders `parity.ts` substitutes, plus a trigger id, so a second run of the same command compares. */
const recorded = (text: string, dirs: Scratch) =>
  text
    .replaceAll(dirs.root, '<root>')
    .replaceAll(dirs.home, '<home>')
    .replaceAll(dirs.project, '<project>')
    .replace(/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/gu, '<id>')
    .replace(/\b(?:trg|fire|env|cp|ckp|scan|rpt|report)_[0-9A-Za-z_-]+/gu, '<ref>')
    .replace(/n:[0-9a-z-]{6,}/gu, 'n:<note>')
    .replace(/\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z/gu, '<time>')
    .replace(/\b1\d{12}\b/gu, '<ms>')

export const transcript = (args: ReadonlyArray<string>, result: CliResult, dirs: Scratch) =>
  recorded(
    [`$ notre ${args.join(' ')}`, result.output, result.failure === undefined ? '' : `[exit ${result.exitCode}] ${result.failure.message}\n`].join('\n'),
    dirs,
  )

interface RemoteParity {
  readonly url: string
  readonly mismatches: Array<string>
  readonly check: (name: string, args: ReadonlyArray<string>, env?: Readonly<Record<string, string>>) => Effect.Effect<{ local: CliResult; remote: CliResult }>
}

/**
 * A case whose local run changes what the remote run would see (a grant, a stored server, a consumed row): run it here,
 * reset it, run it there, and compare the two transcripts. `again` restores what the case expects to find.
 */
export const consumed = (options: {
  readonly parity: RemoteParity
  readonly dirs: Scratch
  readonly name: string
  readonly localArgs: ReadonlyArray<string>
  readonly remoteArgs: ReadonlyArray<string>
  readonly again: Effect.Effect<void>
}) =>
  Effect.gen(function* () {
    const local = yield* notre(options.dirs, options.localArgs, tokenEnv)
    yield* options.again
    const remote = yield* notre(options.dirs, [...options.remoteArgs, '--remote-url', options.parity.url], tokenEnv)
    const [here, there] = [transcript(options.localArgs, local, options.dirs), transcript(options.remoteArgs, remote, options.dirs)]
    if (here !== there) options.parity.mismatches.push(`${options.name}\n--- local\n${here}\n--- remote\n${there}`)
  })
