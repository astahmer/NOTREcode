import * as NodeServices from '@effect/platform-node/NodeServices'
import { assert, describe, it } from '@effect/vitest'
import { Effect, Path, Schema, type Scope } from 'effect'
import { runCliIn } from '@notrecode/cli-plugin/testing'
import { recordOutput } from '@notrecode/cli-plugin/testing/recording'
import { scratch, withScript } from '@notrecode/cli-plugin/testing/scratch'

const live = (name: string, test: () => Effect.Effect<void, unknown, NodeServices.NodeServices | Scope.Scope>, timeout?: number) =>
  it.live(name, () => test().pipe(Effect.scoped, Effect.provide(NodeServices.layer)), timeout)

/** Every id the command prints, so the recording stays stable across runs. */
const uuid = /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/gu

const Threads = Schema.fromJsonString(Schema.Struct({ threads: Schema.Array(Schema.Struct({ id: Schema.String })) }))
const ChangeSet = Schema.fromJsonString(
  Schema.Struct({
    threadId: Schema.String,
    base: Schema.String,
    source: Schema.String,
    files: Schema.Array(Schema.Struct({ path: Schema.String })),
    stats: Schema.Struct({ files: Schema.Number, additions: Schema.Number, deletions: Schema.Number, binary: Schema.Number }),
    truncated: Schema.Boolean,
    note: Schema.NullOr(Schema.String),
  }),
)

describe("notre threads changes: a thread's whole change set from the operation", () => {
  live(
    'prints the grouped list, --json the whole change set, and says what a thread without a workspace needs',
    () =>
      Effect.gen(function* () {
        const dirs = yield* scratch
        // The recording is written only when the run asks for it, like every other golden transcript.
        const recording = (globalThis.process?.env['NOTRECODE_SCREENSHOTS'] ?? '') === '1' ? { NOTRECODE_SCREENSHOTS: '1' } : {}
        // A scratch home has no model, so the turn that creates the thread runs on a scripted one (TurnRouteMissing otherwise).
        const env = { ...recording, ...(yield* withScript(dirs, [{ text: ['Looking at your changes.'] }])) }
        const notre = (args: ReadonlyArray<string>) => runCliIn({ home: dirs.home, project: dirs.project, args, env })
        const json = (args: ReadonlyArray<string>) =>
          Effect.map(runCliIn({ home: dirs.home, project: dirs.project, args: [...args, '--json'] }), result => result.stdout)

        const created = yield* notre(['chat', 'new', 'Review my changes'])
        assert.isTrue(created.success, created.output)
        const thread = (yield* Schema.decodeUnknownEffect(Threads)(yield* json(['threads', 'list']))).threads[0]?.id ?? ''

        const text = yield* notre(['threads', 'changes', thread])
        assert.isTrue(text.success, text.output)
        assert.include(text.stdout, `thread ${thread}`)
        assert.include(text.stdout, 'no workspace')
        assert.include(text.stdout, 'note:')

        const changes = yield* Schema.decodeUnknownEffect(ChangeSet)(yield* json(['threads', 'changes', thread]))
        assert.strictEqual(changes.threadId, thread)
        assert.strictEqual(changes.source, 'none')
        assert.deepStrictEqual(changes.files, [])
        assert.deepStrictEqual(changes.stats, { files: 0, additions: 0, deletions: 0, binary: 0 })
        assert.isTrue((changes.note ?? '').length > 0, 'a thread without a workspace says what to run')

        const alias = yield* notre(['review', 'diff', thread])
        assert.strictEqual(alias.stdout, text.stdout, 'notre review diff is the same generated command')

        const help = yield* notre(['threads', 'changes', '--help'])
        assert.isTrue(help.success, help.output)
        assert.include(help.output, 'notre threads changes [flags] [<thread>]')

        const path = yield* Path.Path
        yield* recordOutput({
          directory: path.resolve(import.meta.dirname, '..', 'artifacts'),
          name: 'threads-changes',
          command: 'threads changes <thread>',
          text: text.stdout.replaceAll(uuid, '<id>'),
          replace: [[thread, '<thread>']],
        })
      }),
    60_000,
  )
})
