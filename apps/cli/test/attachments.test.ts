import * as NodeServices from '@effect/platform-node/NodeServices'
import { assert, describe, it } from '@effect/vitest'
import { Effect, FileSystem, Result, Schema, type Scope } from 'effect'
import { Base64 } from 'effect/encoding'
import { runCliIn } from '@notrecode/cli-testing'
import { recordOutput } from '@notrecode/cli-testing/recording'
import { scratch, type Scratch, withScript } from '@notrecode/cli-testing/scratch'

const live = (name: string, test: () => Effect.Effect<void, unknown, NodeServices.NodeServices | Scope.Scope>, timeout?: number) =>
  it.live(name, () => test().pipe(Effect.scoped, Effect.provide(NodeServices.layer), Effect.orDie), timeout)

/** A 1×1 transparent PNG. */
const png = Result.getOrThrow(Base64.decode('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg=='))

const Listed = Schema.fromJsonString(
  Schema.Struct({
    artifacts: Schema.Array(
      Schema.Struct({
        name: Schema.NullOr(Schema.String),
        mediaType: Schema.String,
        pinned: Schema.Boolean,
        size: Schema.Number,
        thread: Schema.NullOr(Schema.String),
      }),
    ),
  }),
)
const decodeListed = Schema.decodeUnknownSync(Listed)

const placeholders = (dirs: Scratch, text: string) => [
  [dirs.home, '<home>'] as const,
  [dirs.project, '<project>'] as const,
  ...[...text.matchAll(/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/gu)].map(match => [match[0], '<id>'] as const),
  ...[...text.matchAll(/\b1[0-9]{12}\b/gu)].map(match => [match[0], '<millis>'] as const),
]

const prepare = Effect.gen(function* () {
  const dirs = yield* scratch
  const fs = yield* FileSystem.FileSystem
  yield* fs.writeFile(dirs.file('dot.png'), png)
  yield* dirs.write('notes.md', '# Notes\nship it')
  const script = yield* withScript(dirs, [{ text: ['I see a single transparent pixel.'] }, { text: ['Still one pixel.'] }])

  return { dirs, env: script }
})

describe.concurrent('attachments in the CLI', () => {
  live(
    'notre chat --attach sends an image the artifact store keeps; notre artifacts list shows it',
    () =>
      Effect.gen(function* () {
        const { dirs, env } = yield* prepare
        const chat = yield* runCliIn({ home: dirs.home, project: dirs.project, args: ['chat', 'new', 'What is in this image?', '--attach', 'dot.png'], env })
        assert.isTrue(chat.success, chat.output)
        assert.include(chat.output, '[attached dot.png]')
        assert.include(chat.stdout, 'I see a single transparent pixel.')
        yield* recordOutput({
          directory: 'apps/cli/artifacts',
          name: 'chat-attach',
          command: 'notre chat new "What is in this image?" --attach dot.png',
          text: chat.output,
          replace: placeholders(dirs, chat.output),
        })

        const listed = yield* runCliIn({ home: dirs.home, project: dirs.project, args: ['artifacts', 'list'], env })
        assert.isTrue(listed.success, listed.output)
        assert.include(listed.stdout, 'image/png')
        assert.include(listed.stdout, 'dot.png')
        yield* recordOutput({
          directory: 'apps/cli/artifacts',
          name: 'artifacts-list',
          command: 'notre artifacts list',
          text: listed.output,
          replace: placeholders(dirs, listed.output),
        })

        const json = yield* runCliIn({ home: dirs.home, project: dirs.project, args: ['artifacts', 'list', '--json'], env })
        const artifact = decodeListed(json.stdout).artifacts.find(each => each.name === 'dot.png')
        assert.deepInclude(artifact, { pinned: true, size: 70 })
        assert.isString(artifact?.thread)
      }),
    60_000,
  )

  live(
    '-p with @dot.png attaches the image and @notes.md inlines the text',
    () =>
      Effect.gen(function* () {
        const { dirs, env } = yield* prepare
        const printed = yield* runCliIn({ home: dirs.home, project: dirs.project, args: ['-p', 'Compare @dot.png with @notes.md'], env })
        assert.isTrue(printed.success, printed.output)
        assert.include(printed.output, '[attached notes.md, dot.png]')
        yield* recordOutput({
          directory: 'apps/cli/artifacts',
          name: 'print-mention-image',
          command: 'notre -p "Compare @dot.png with @notes.md"',
          text: printed.output,
          replace: placeholders(dirs, printed.output),
        })
        const json = yield* runCliIn({ home: dirs.home, project: dirs.project, args: ['artifacts', 'list', '--json'], env })
        // The run record keeps the system prompt as an artifact too (agent-loop step-record); only attachments count here.
        const names = decodeListed(json.stdout).artifacts.filter(each => each.name !== 'system-prompt.md')
        assert.deepStrictEqual(
          names.map(each => [each.name, each.mediaType]),
          [['dot.png', 'image/png']],
          'only the image became an artifact; the text was inlined',
        )
      }),
    60_000,
  )

  live(
    '--attach of a missing file fails with a hint before anything is posted',
    () =>
      Effect.gen(function* () {
        const { dirs, env } = yield* prepare
        const failed = yield* runCliIn({ home: dirs.home, project: dirs.project, args: ['chat', 'new', 'look', '--attach', 'nope.png'], env })
        assert.isFalse(failed.success)
        assert.include(failed.failure?.message ?? '', 'nope.png')
        assert.include(failed.failure?.hint ?? '', 'nothing was posted')
        yield* recordOutput({
          directory: 'apps/cli/artifacts',
          name: 'chat-attach-missing',
          command: 'notre chat new look --attach nope.png',
          text: `${failed.output}error: ${failed.failure?.message}\nhint: ${failed.failure?.hint}\n`,
          replace: placeholders(dirs, failed.output),
        })
        const threads = yield* runCliIn({ home: dirs.home, project: dirs.project, args: ['threads', 'list', '--json'], env })
        assert.include(threads.stdout, '"threads": []')
      }),
    60_000,
  )
})
