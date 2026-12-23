import * as NodeServices from '@effect/platform-node/NodeServices'
import { assert, describe, it } from '@effect/vitest'
import { Effect, Schema, type Scope } from 'effect'
import { runCliIn } from '@notrecode/cli-testing'
import { recordOutput } from '@notrecode/cli-testing/recording'
import { scratch, type Scratch, withScript } from '@notrecode/cli-testing/scratch'

const live = (name: string, test: () => Effect.Effect<void, unknown, NodeServices.NodeServices | Scope.Scope>, timeout?: number) =>
  it.live(name, () => test().pipe(Effect.scoped, Effect.provide(NodeServices.layer), Effect.orDie), timeout)

const Result = Schema.fromJsonString(Schema.Struct({ threadId: Schema.String }))

/** The machine a receipt names is this host's: masked, so the recorded output reads the same on every machine. */
const placeholders = (dirs: Scratch, text: string) => [
  [dirs.home, '<home>'] as const,
  ...[...text.matchAll(/\[Answered on (.+?) · scripted\//gu)].flatMap(match => (match[1] === undefined ? [] : [[match[1], '<machine>'] as const])),
  [dirs.project, '<project>'] as const,
  ...[...text.matchAll(/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/gu)].map(match => [match[0], '<id>'] as const),
  ...[...text.matchAll(/\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z/gu)].map(match => [match[0], '<time>'] as const),
]

describe('the model a thread runs on, from the CLI', () => {
  live(
    '`notre threads show` names the model and its changes, `notre threads model` lists each change old → new',
    () =>
      Effect.gen(function* () {
        const dirs = yield* scratch
        const first = yield* runCliIn({
          home: dirs.home,
          project: dirs.project,
          args: ['-p', 'first', '--output-format', 'json'],
          env: yield* withScript(dirs, [{ text: ['One.'] }], 'one.json'),
        })
        const thread = Schema.decodeUnknownSync(Result)(first.stdout).threadId
        yield* runCliIn({
          home: dirs.home,
          project: dirs.project,
          args: ['-p', '--resume', thread, '--model', 'scripted/fast', 'second', '--output-format', 'json'],
          env: yield* withScript(dirs, [{ text: ['Two.'] }], 'two.json'),
        })

        const shown = yield* runCliIn({ home: dirs.home, project: dirs.project, args: ['threads', 'show', thread] })
        assert.isTrue(shown.success, shown.output)
        assert.match(shown.stdout, new RegExp(`^ {2}model +scripted/fast · 1 change\\(s\\): notre threads model ${thread}$`, 'mu'), shown.stdout)
        // The first answer's receipt (lead decision 2026-12-06): the machine, then the model, after the answer's text.
        assert.match(shown.stdout, /\tOne\. \[Answered on .+ · scripted\/default\]$/mu, shown.stdout)
        assert.include(shown.stdout, '[Model scripted/default → scripted/fast (selected)]')

        const model = yield* runCliIn({ home: dirs.home, project: dirs.project, args: ['threads', 'model', thread] })
        assert.isTrue(model.success, model.output)
        assert.include(model.stdout, `${thread}\tscripted/fast · scripted`)
        assert.match(model.stdout, /\tinitial\tscripted\/default\tby /u)
        assert.match(model.stdout, /\tselected\tscripted\/default → scripted\/fast\tby /u)
        yield* recordOutput({
          directory: 'plugins/threads/artifacts',
          name: 'threads-model',
          command: 'notre threads model <thread>',
          text: model.output,
          replace: placeholders(dirs, model.output),
        })
        yield* recordOutput({
          directory: 'plugins/threads/artifacts',
          name: 'threads-show-model',
          command: 'notre threads show <thread>',
          text: shown.output,
          replace: placeholders(dirs, shown.output),
        })
      }),
    // Three CLI runs in process, two of them scripted turns.
    30_000,
  )
})
