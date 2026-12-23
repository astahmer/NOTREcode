import * as NodeServices from '@effect/platform-node/NodeServices'
import { assert, describe, it } from '@effect/vitest'
import { Effect, Schema, type Scope } from 'effect'
import { type CliResult, runCliIn } from '@notrecode/cli-testing'
import { recordOutput } from '@notrecode/cli-testing/recording'
import { scratch, type Scratch, withScript } from '@notrecode/cli-testing/scratch'

const live = (name: string, test: () => Effect.Effect<void, unknown, NodeServices.NodeServices | Scope.Scope>, timeout?: number) =>
  it.live(name, () => test().pipe(Effect.scoped, Effect.provide(NodeServices.layer)), timeout)

const Runs = Schema.fromJsonString(Schema.Array(Schema.Struct({ runId: Schema.String, threadId: Schema.NullOr(Schema.String), state: Schema.String })))
const Shown = Schema.fromJsonString(
  Schema.Struct({ runId: Schema.String, kind: Schema.String, state: Schema.String, pin: Schema.Struct({ identity: Schema.String }) }),
)

const script = JSON.stringify([{ text: ['Release notes outline ready.'] }])

/** A turn whose only step is an edit: it parks on the tool approval unless the caller passes `--yes`. */
const parking = JSON.stringify([{ toolCalls: [{ name: 'fs_edit', params: { path: 'notes.txt', edits: [{ old: 'hello', new: 'goodbye' }] } }] }])

const idPattern = /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/gu

/** Ids and the scratch paths become placeholders, so two recordings of the same report diff cleanly. */
const placeholders = (text: string, dirs: Scratch): ReadonlyArray<readonly [string, string]> => [
  [dirs.home, '<home>'],
  [dirs.project, '<project>'],
  ...[...new Set([...text.matchAll(idPattern)].map(match => match[0]))].map((id, index): readonly [string, string] => [id, `<id${index + 1}>`]),
]

describe('notre runs show', () => {
  live(
    'one run as a report without --json, and the operation’s own JSON with it',
    () =>
      Effect.gen(function* () {
        const dirs = yield* scratch
        const env = yield* withScript(dirs, script)
        const notre = (args: ReadonlyArray<string>): Effect.Effect<CliResult> => runCliIn({ home: dirs.home, project: dirs.project, args, env })

        const chat = yield* notre(['chat', 'new', 'Draft the release notes'])
        assert.isTrue(chat.success, chat.output)
        const listed = (yield* Schema.decodeUnknownEffect(Runs)((yield* notre(['runs', 'list', '--json'])).stdout))[0]
        const runId = listed?.runId ?? ''
        assert.isNotEmpty(runId, 'the scripted turn left one run to show')
        // The head line names the thread by the 8 characters `runs list` prints, so the recording masks that form too.
        const thread = listed?.threadId ?? ''

        const shown = yield* notre(['runs', 'show', runId])
        assert.isTrue(shown.success, shown.output)
        // The report, not the payload: a head line naming the run, its kind and its state, then the run's own rows.
        const [head] = shown.stdout.split('\n')
        assert.match(head ?? '', /^run \S+ · agent\.turn · completed/u)
        assert.isFalse(shown.stdout.startsWith('{'), 'a bare JSON document is what --json is for')
        assert.include(shown.stdout, 'input  {')
        // A status line names the one command that reads the run's journal next.
        assert.include(shown.stderr, `next: notre runs timeline ${runId}`)

        // `--json` still hands a script the operation's own output.
        const asJson = yield* notre(['runs', 'show', runId, '--json'])
        assert.isTrue(asJson.success, asJson.output)
        const decoded = yield* Schema.decodeUnknownEffect(Shown)(asJson.stdout)
        assert.deepStrictEqual([decoded.runId, decoded.kind, decoded.state], [runId, 'agent.turn', 'completed'])

        // The pin's identity is a content hash of this build's plugin generation, so the recording masks the word `fingerprint`.
        const transcript = [shown.stdout.trimEnd(), shown.stderr.trimEnd()].join('\n')
        yield* recordOutput({
          directory: 'apps/cli/artifacts',
          name: 'runs-show',
          command: 'notre runs show <run>',
          text: transcript,
          // Full ids first: the head line's 8-character thread is a prefix of the uuid the input row still spells out.
          replace: [
            ...placeholders(transcript, dirs),
            ...(thread === '' ? [] : ([[thread.slice(0, 8), '<thread>']] as const)),
            [decoded.pin.identity, '<hash>'],
          ],
        })
      }),
    // Three in-process boots of the CLI profile and one scripted turn: the first boot pays the plugin graph.
    30_000,
  )

  live(
    'a parked run says which approval it waits on, without --json',
    () =>
      Effect.gen(function* () {
        const dirs = yield* scratch
        yield* dirs.write('notes.txt', 'hello world\n')
        const env = yield* withScript(dirs, parking)
        const notre = (args: ReadonlyArray<string>): Effect.Effect<CliResult> => runCliIn({ home: dirs.home, project: dirs.project, args, env })

        // Without `--yes` the turn stops at the edit's approval, so the run is waiting and `runs show` is where a person
        // reads what it waits for.
        const chat = yield* notre(['chat', 'new', 'rename hello'])
        assert.isFalse(chat.success, chat.output)
        const runs = yield* Schema.decodeUnknownEffect(Runs)((yield* notre(['runs', 'list', '--json'])).stdout)
        const waiting = runs.find(run => run.state === 'waitingApproval')
        assert.isDefined(waiting, 'the edit parked a run on its approval')

        const shown = yield* notre(['runs', 'show', waiting?.runId ?? ''])
        assert.isTrue(shown.success, shown.output)
        const [head, approval] = shown.stdout.split('\n')
        assert.match(head ?? '', /· waitingApproval(?: · thread \S+)?$/u)
        assert.match(approval ?? '', /^waiting for approval: \S+$/u)
        assert.include(shown.stderr, `next: notre runs timeline ${waiting?.runId ?? ''}`)
      }),
    // Three in-process boots of the CLI profile and one scripted turn that parks.
    30_000,
  )
})
