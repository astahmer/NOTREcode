import * as NodeServices from '@effect/platform-node/NodeServices'
import { assert, describe, it } from '@effect/vitest'
import { ComposerCommands } from '@notrecode/cli-plugin/composer-commands'
import { runCliIn } from '@notrecode/cli-testing'
import { recordOutput } from '@notrecode/cli-testing/recording'
import { scratch, type Scratch, withScript } from '@notrecode/cli-testing/scratch'
import { instructionsInitCommand } from '@notrecode/instructions/ui-metadata'
import { UiContribution } from '@notrecode/runtime-contracts/ui-contribution'
import { Effect, Path, Schema, type Scope } from 'effect'

/**
 * `/init` on the real CLI: `instructions.init` refuses to overwrite an existing AGENTS.md without the opt-in, returns
 * the preview, and starts a turn with the init prompt when none exists. Recorded output lives in
 * `plugins/instructions/artifacts/` with `NOTRECODE_SCREENSHOTS=1`.
 */
const live = (name: string, test: () => Effect.Effect<void, unknown, NodeServices.NodeServices | Scope.Scope>, timeout?: number) =>
  it.live(name, () => test().pipe(Effect.scoped, Effect.provide(NodeServices.layer), Effect.orDie), timeout)

const Thread = Schema.Struct({ id: Schema.String })
const Messages = Schema.Struct({
  messages: Schema.Array(
    Schema.Struct({
      parts: Schema.Array(Schema.Struct({ _tag: Schema.String, text: Schema.optionalKey(Schema.String) })),
    }),
  ),
})
const Runs = Schema.Array(Schema.Struct({ runId: Schema.String, threadId: Schema.NullOr(Schema.String) }))

const decode = <A>(schema: Schema.Codec<A, unknown>, text: string) => Schema.decodeUnknownSync(Schema.fromJsonString(schema))(text)

const createThread = (dirs: Scratch, title: string) =>
  Effect.gen(function* () {
    const created = yield* runCliIn({ home: dirs.home, project: dirs.project, args: ['threads', 'new', title, '--json'] })
    assert.isTrue(created.success, `${created.output}\n${created.failure?.message ?? ''}\n${created.failure?.hint ?? ''}`)

    return decode(Thread, created.stdout).id
  })

const messageTexts = (dirs: Scratch, thread: string) =>
  Effect.gen(function* () {
    const listed = yield* runCliIn({ home: dirs.home, project: dirs.project, args: ['threads', 'messages', thread, '--json'] })
    assert.isTrue(listed.success, `${listed.output}\n${listed.failure?.message ?? ''}\n${listed.failure?.hint ?? ''}`)

    return decode(Messages, listed.stdout).messages.flatMap(message => message.parts.flatMap(part => (part.text === undefined ? [] : [part.text])))
  })

describe('/init', () => {
  live(
    'refuses to overwrite AGENTS.md without the opt-in: returns the preview and starts no turn',
    () =>
      Effect.gen(function* () {
        const path = yield* Path.Path
        const dirs = yield* scratch
        yield* dirs.write('AGENTS.md', '# Existing guide\n')
        const thread = yield* createThread(dirs, 'init preview')
        const result = yield* runCliIn({ home: dirs.home, project: dirs.project, args: ['instructions', 'init', thread] })
        assert.isTrue(result.success, `${result.output}\n${result.failure?.message ?? ''}\n${result.failure?.hint ?? ''}`)
        assert.include(result.stdout, `AGENTS.md already exists at ${dirs.project}/AGENTS.md`)
        assert.include(result.stdout, '--overwrite')
        assert.strictEqual(yield* dirs.read('AGENTS.md'), '# Existing guide\n', 'the existing AGENTS.md is untouched')
        assert.deepStrictEqual(yield* messageTexts(dirs, thread), [], 'nothing was posted to the thread')
        const runs = yield* runCliIn({ home: dirs.home, project: dirs.project, args: ['runs', 'list', '--json'] })
        assert.isTrue(runs.success, `${runs.output}\n${runs.failure?.message ?? ''}\n${runs.failure?.hint ?? ''}`)
        assert.deepStrictEqual(decode(Runs, runs.stdout), [], 'no turn was started')
        yield* recordOutput({
          directory: path.resolve(import.meta.dirname, '..', '..', '..', 'plugins', 'instructions', 'artifacts'),
          name: 'init-preview',
          command: 'notre instructions init <thread>',
          text: result.output,
          replace: [
            [dirs.root, '<tmp>'],
            [thread, '<thread>'],
          ],
        })
      }),
    60_000,
  )

  live(
    'starts a turn with the init prompt when the project has no AGENTS.md',
    () =>
      Effect.gen(function* () {
        const path = yield* Path.Path
        const dirs = yield* scratch
        const env = yield* withScript(dirs, [{ text: ['Wrote AGENTS.md.'] }])
        const thread = yield* createThread(dirs, 'init start')
        const result = yield* runCliIn({ home: dirs.home, project: dirs.project, args: ['instructions', 'init', thread], env })
        assert.isTrue(result.success, `${result.output}\n${result.failure?.message ?? ''}\n${result.failure?.hint ?? ''}`)
        assert.include(result.stdout, `asked the agent to write ${dirs.project}/AGENTS.md`)
        const texts = yield* messageTexts(dirs, thread)
        assert.isTrue(
          texts.some(text => text.includes('Generate a file named AGENTS.md') && text.includes('Title the document "Repository Guidelines"')),
          `the turn starts with the init prompt: ${JSON.stringify(texts)}`,
        )
        const runId = /^started turn (\S+) on /mu.exec(result.stdout)?.[1] ?? ''
        assert.notStrictEqual(runId, '', 'the output names the run it started')
        yield* recordOutput({
          directory: path.resolve(import.meta.dirname, '..', '..', '..', 'plugins', 'instructions', 'artifacts'),
          name: 'init-start',
          command: 'notre instructions init <thread>',
          text: result.output,
          replace: [
            [dirs.root, '<tmp>'],
            [thread, '<thread>'],
            [runId, '<run>'],
          ],
        })
      }),
    60_000,
  )

  it('binds the composer /init slash command to instructions.init on the open thread', () => {
    assert.isTrue(Schema.is(UiContribution)(instructionsInitCommand))
    const read = ComposerCommands.read([instructionsInitCommand])
    assert.deepStrictEqual(
      read.map(command => [command.slash, command.operation, command.needsThread]),
      [['init', 'instructions.init', true]],
    )
    const [command] = read
    assert.isNull(ComposerCommands.input(command!, null))
    assert.deepStrictEqual(ComposerCommands.input(command!, 't1'), { threadId: 't1' })
  })
})
