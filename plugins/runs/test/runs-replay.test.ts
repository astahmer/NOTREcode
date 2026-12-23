import * as NodeServices from '@effect/platform-node/NodeServices'
import { assert, describe, it } from '@effect/vitest'
import { Effect, Path, Schema, type Scope } from 'effect'
import { type CliResult, runCliIn } from '@notrecode/cli-testing'
import { recordOutput } from '@notrecode/cli-testing/recording'
import { scratch, withScript } from '@notrecode/cli-testing/scratch'

const live = (name: string, test: () => Effect.Effect<void, unknown, NodeServices.NodeServices | Scope.Scope>, timeout?: number) =>
  it.live(name, () => test().pipe(Effect.scoped, Effect.provide(NodeServices.layer)), timeout)

const Runs = Schema.fromJsonString(Schema.Array(Schema.Struct({ runId: Schema.String })))

describe('notre runs record / replay / diff-records / fork / prune', () => {
  live(
    'records two agent turns, replays one without a model call, and explains how the two differ',
    () =>
      Effect.gen(function* () {
        const path = yield* Path.Path
        const dirs = yield* scratch
        const scriptFile = (yield* withScript(dirs, [{ text: ['Release notes outline ready.'] }])).NOTRECODE_SCRIPTED_MODEL
        // Each CLI process starts the script over; the replays get none, so a model call there would fail the replay.
        const noModel = (yield* withScript(dirs, [], 'no-turns.json')).NOTRECODE_SCRIPTED_MODEL
        const transcript: Array<string> = []
        const notre = (args: ReadonlyArray<string>, record = true, script = scriptFile) =>
          Effect.gen(function* () {
            const result: CliResult = yield* runCliIn({ home: dirs.home, project: dirs.project, args, env: { NOTRECODE_SCRIPTED_MODEL: script } })

            const rendered = result.failure === undefined ? result.output : `${result.output}error: ${result.failure.message}\nhint: ${result.failure.hint}\n`
            if (record) transcript.push(`$ notre ${args.map(arg => (arg.includes(' ') ? `'${arg}'` : arg)).join(' ')}\n${rendered}`)
            return result
          })

        assert.isTrue((yield* notre(['chat', 'new', 'Draft the release notes'])).success)
        const first = (yield* Schema.decodeUnknownEffect(Runs)((yield* notre(['runs', 'list', '--json'], false)).stdout))[0]?.runId ?? ''

        const record = yield* notre(['runs', 'record', first])
        assert.isTrue(record.success, record.output)
        assert.match(record.stdout, /^run \S+ · agent\.turn · input [0-9a-f]{16} · pin [0-9a-f]{16}/)
        assert.match(record.stdout, /plugin {2}agent-loop@\S+\t#[0-9a-f]{16}/)
        assert.match(record.stdout, /step {4}step:1:model\tscripted\/default\tsystem [0-9a-f]{16}\ttools [0-9a-f]{16}/)

        const replay = yield* notre(['runs', 'replay', first], true, noModel)
        assert.isTrue(replay.success, replay.output)
        assert.match(replay.stdout, /^identical\t\S+ · agent\.turn · completed · \d+ of \d+ steps/)
        assert.include(replay.stdout, 'without repeating an effect')
        const until = yield* notre(['runs', 'replay', first, '--until', '1'], true, noModel)
        assert.match(until.stdout, /^stopped\t/)

        assert.isTrue((yield* notre(['chat', 'new', 'Draft the changelog'])).success)
        const runs = yield* Schema.decodeUnknownEffect(Runs)((yield* notre(['runs', 'list', '--json'], false)).stdout)
        const second = runs.find(run => run.runId !== first)?.runId ?? ''
        const diff = yield* notre(['runs', 'diff-records', '--a', first, '--b', second])
        assert.isTrue(diff.success, diff.output)
        assert.include(diff.stdout, 'different')
        assert.include(diff.stdout, 'step:1:model.messages\tthe conversation sent to the model differs')

        // A full-copy fork replays every step from the journal: no model call, so the empty script is enough.
        const fork = yield* notre(['runs', 'fork', first, '--through', '4'], true, noModel)
        assert.isTrue(fork.success, `${fork.output}${fork.failure?.message ?? ''} ${fork.failure?.hint ?? ''}`)
        assert.match(fork.stdout, /^forked \S+ through step 4 → \S+ · completed/)
        const storage = yield* notre(['runs', 'storage'])
        assert.isTrue(storage.success, storage.output)
        assert.match(storage.stdout, /^runs 3 \(3 settled, prunable\) · held artifacts [1-9]\d* \([1-9]\d* bytes\)/)
        // The fork is the newest settled run: --keep-latest 1 keeps it and the prompt texts it holds.
        const pruned = yield* notre(['runs', 'prune', '--older-than-days', '0', '--keep-latest', '1', '--yes'])
        assert.isTrue(pruned.success, `${pruned.output}${pruned.failure?.message ?? ''} ${pruned.failure?.hint ?? ''}`)
        assert.include(pruned.stdout, `pruned  ${first}`)
        assert.include(pruned.stdout, `pruned  ${second}`)
        const left = yield* notre(['runs', 'storage'])
        assert.match(left.stdout, /^runs 1 \(1 settled, prunable\) · held artifacts [1-9]\d* \([1-9]\d* bytes\)/)

        let text = transcript.join('\n')
        text = text
          .replaceAll(first, '<run-a>')
          .replaceAll(second, '<run-b>')
          .replace(/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/g, '<id>')
          .replaceAll(dirs.root, '<tmp>')
        text = text.replace(/\b[0-9a-f]{16}\b/g, '<hash>').replace(/sha256:[0-9a-f]{64}/g, 'sha256:<hash>')
        yield* recordOutput({
          directory: path.resolve(import.meta.dirname, '..', 'artifacts'),
          name: 'runs-replay-session',
          command: 'notre runs record / replay / diff-records / fork / prune (one session)',
          text,
          replace: [],
        })
      }),
    // Eight one-shot CLI boots and two scripted agent turns: ~8 s alone; at load average 100 the first cold boot alone took 32 s (47 s total).
    120_000,
  )
})
