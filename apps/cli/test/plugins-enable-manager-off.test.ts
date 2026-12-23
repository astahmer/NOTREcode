import * as NodeServices from '@effect/platform-node/NodeServices'
import { assert, describe, it } from '@effect/vitest'
import { Effect, FileSystem, Path, Schema, type Scope } from 'effect'
import { runCliIn } from '@notrecode/cli-testing'
import { scratch, type Scratch } from '@notrecode/cli-testing/scratch'

/**
 * Golden rule 1, slice S3 of plans/work/any-plugin-off.md: with plugin-manager off, `notre plugins enable` was not
 * registered, so the hint every refusal printed (`notre plugins enable <id>`) failed the same way and only a hand edit of
 * config.json brought anything back. The core runtime keeps a minimal `plugins.list` / `enable` / `disable` of its own.
 */

const live = (name: string, test: () => Effect.Effect<void, unknown, NodeServices.NodeServices | Scope.Scope>, timeout?: number) =>
  it.live(name, () => test().pipe(Effect.scoped, Effect.provide(NodeServices.layer)), timeout)

const notre = (dirs: Scratch, args: ReadonlyArray<string>) => runCliIn({ home: dirs.home, project: dirs.project, args })

const Listed = Schema.fromJsonString(
  Schema.Array(Schema.Struct({ id: Schema.String, kind: Schema.String, status: Schema.String, exposes: Schema.Array(Schema.String) })),
)

const turnOff = Effect.fn('plugins turnOff')(function* (dirs: Scratch, ids: ReadonlyArray<string>) {
  const fs = yield* FileSystem.FileSystem
  const path = yield* Path.Path
  const builtin = Object.fromEntries(ids.map(id => [id, { enabled: false }]))
  yield* fs.writeFileString(path.join(dirs.home, 'config.json'), JSON.stringify({ plugins: { builtin } }))
})

const statusOf = Effect.fn('plugins statusOf')(function* (dirs: Scratch, id: string) {
  const listed = yield* notre(dirs, ['plugins', 'list', '--json'])

  assert.isTrue(listed.success, listed.output)
  return (yield* Schema.decodeUnknownEffect(Listed)(listed.stdout)).find(plugin => plugin.id === id)?.status
})

describe('the way back with plugin-manager off', () => {
  live(
    'plugin-manager off alone: `notre plugins list` answers and `notre plugins enable plugin-manager` turns it back on',
    () =>
      Effect.gen(function* () {
        const dirs = yield* scratch
        yield* turnOff(dirs, ['plugin-manager'])
        assert.strictEqual(yield* statusOf(dirs, 'plugin-manager'), 'disabled')

        const enabled = yield* notre(dirs, ['plugins', 'enable', 'plugin-manager'])
        assert.isTrue(enabled.success, enabled.output)
        assert.strictEqual(yield* statusOf(dirs, 'plugin-manager'), 'enabled')
      }),
    120_000,
  )

  live(
    'every built-in off: `notre plugins enable plugin-manager` runs, and `notre plugins disable` turns one off again',
    () =>
      Effect.gen(function* () {
        const dirs = yield* scratch
        const listed = yield* notre(dirs, ['plugins', 'list', '--json'])
        assert.isTrue(listed.success, listed.output)
        const builtins = (yield* Schema.decodeUnknownEffect(Listed)(listed.stdout)).filter(plugin => plugin.kind === 'builtin').map(plugin => plugin.id)
        yield* turnOff(dirs, builtins)

        const enabled = yield* notre(dirs, ['plugins', 'enable', 'plugin-manager'])
        assert.isTrue(enabled.success, enabled.output)
        assert.strictEqual(yield* statusOf(dirs, 'plugin-manager'), 'enabled')

        yield* turnOff(dirs, builtins)
        const activity = yield* notre(dirs, ['plugins', 'enable', 'activity'])
        assert.isTrue(activity.success, activity.output)
        const disabled = yield* notre(dirs, ['plugins', 'disable', 'activity'])
        assert.isTrue(disabled.success, disabled.output)
        assert.strictEqual(yield* statusOf(dirs, 'activity'), 'disabled')
      }),
    180_000,
  )

  live(
    'plugin-manager and ui-host off: the list still says ui-host serves ui.*, so the web page can name it',
    () =>
      Effect.gen(function* () {
        const dirs = yield* scratch
        yield* turnOff(dirs, ['plugin-manager', 'ui-host'])
        const listed = yield* notre(dirs, ['plugins', 'list', '--json'])
        assert.isTrue(listed.success, listed.output)
        const uiHost = (yield* Schema.decodeUnknownEffect(Listed)(listed.stdout)).find(plugin => plugin.id === 'ui-host')
        assert.strictEqual(uiHost?.status, 'disabled')
        assert.include(uiHost?.exposes ?? [], 'ui.*')
      }),
    120_000,
  )
})
