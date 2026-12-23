import * as NodeServices from '@effect/platform-node/NodeServices'
import { assert, describe, it } from '@effect/vitest'
import { Effect, FileSystem, Path, Schema } from 'effect'
import { runCliIn } from '@notrecode/cli-testing'
import { scratch } from '@notrecode/cli-testing/scratch'

const Created = Schema.fromJsonString(Schema.Struct({ id: Schema.String }))
const Asked = Schema.fromJsonString(Schema.Struct({ state: Schema.String }))

describe('side chat CLI', () => {
  it.live(
    'runs a side question with the configured scripted model',
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem
        const path = yield* Path.Path
        const dirs = yield* scratch
        const script = path.join(dirs.root, 'turns.json')
        yield* fs.writeFileString(script, JSON.stringify([{ text: ['Side answer'] }]))
        yield* fs.writeFileString(
          path.join(dirs.home, 'config.json'),
          JSON.stringify({ plugins: { builtin: { 'agent-loop': { config: { defaultModel: 'scripted/default' } } } } }),
        )
        const notre = (...args: ReadonlyArray<string>) => runCliIn({ home: dirs.home, project: dirs.project, args, env: { NOTRECODE_SCRIPTED_MODEL: script } })
        const created = yield* notre('threads', 'new', 'Side chat', '--json')
        assert.isTrue(created.success, created.output)
        const thread = Schema.decodeUnknownSync(Created)(created.stdout).id
        const asked = yield* notre('threads', 'side', 'ask', thread, 'Hello', '--wait', '--json')
        assert.isTrue(asked.success, asked.output)
        assert.strictEqual(Schema.decodeUnknownSync(Asked)(asked.stdout).state, 'completed')
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
    60_000,
  )
})
