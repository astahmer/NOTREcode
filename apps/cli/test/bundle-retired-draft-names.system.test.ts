import * as NodeServices from '@effect/platform-node/NodeServices'
import { assert, describe, it } from '@effect/vitest'
import { runNotre, servedBundle } from '@notrecode/cli-testing/served'
import { Effect, FileSystem, Path, Schema } from 'effect'

/**
 * A saved `web.draftNames` (the question the old build asked, now the plugin draft-names) must not stop the built app. The
 * first command on a home that carries it, in config.json and in a profile the installation uses, drops that one key and
 * keeps `busyEnter`; the removal line is logged once; the second command changes no byte of the file; then the new setting
 * and the plugin switch are written. The file is read as JSON and its values compared, never as text.
 *
 * Exception to "no compatibility code": this file and the start's removal (packages/runtime/src/config.ts) go away with the
 * first public release. Each case uses its own scratch home; nothing here serves, builds for a live installation or connects.
 */

const removed = 'web.draftNames removed: names in drafts is now a plugin, off by default'

/** The parts of a stored document this test reads: the web plugin's config and the draft-names settings, when present. */
const Stored = Schema.fromJsonString(
  Schema.Struct({
    plugins: Schema.Struct({
      builtin: Schema.Struct({
        web: Schema.optionalKey(
          Schema.Struct({ config: Schema.Struct({ busyEnter: Schema.optionalKey(Schema.String), draftNames: Schema.optionalKey(Schema.String) }) }),
        ),
        'draft-names': Schema.optionalKey(
          Schema.Struct({ enabled: Schema.optionalKey(Schema.Boolean), config: Schema.optionalKey(Schema.Struct({ ask: Schema.optionalKey(Schema.String) })) }),
        ),
      }),
    }),
  }),
)

const storedWeb = (text: string) => Schema.decodeUnknownSync(Stored)(text).plugins.builtin.web?.config

describe('the built app starts with a saved web.draftNames', () => {
  it.live(
    'in config.json: the first command removes the key once, the second changes nothing, the new setting is written',
    () =>
      Effect.scoped(
        Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem
          const path = yield* Path.Path
          const bundle = path.join(yield* servedBundle, 'notre.mjs')
          const home = yield* fs.makeTempDirectoryScoped({ prefix: 'retired-draft-names-config-' })
          const file = path.join(home, 'config.json')
          yield* fs.writeFileString(file, JSON.stringify({ plugins: { builtin: { web: { config: { busyEnter: 'steer', draftNames: 'press' } } } } }))

          const first = yield* runNotre({ bundle, home, cwd: home, args: ['config', 'get', 'draft-names.ask', '--json'] })
          assert.strictEqual(first.code, 0, first.stderr)
          const afterFirst = yield* fs.readFileString(file)
          const webAfterFirst = storedWeb(afterFirst)
          assert.strictEqual(webAfterFirst?.draftNames, undefined, 'the saved draftNames is gone')
          assert.strictEqual(webAfterFirst?.busyEnter, 'steer', 'busyEnter is unchanged')
          assert.strictEqual((first.stdout + first.stderr).split(removed).length - 1, 1, 'the removal line is logged once')

          const second = yield* runNotre({ bundle, home, cwd: home, args: ['plugins', 'list', '--json'] })
          assert.strictEqual(second.code, 0, second.stderr)
          assert.strictEqual(yield* fs.readFileString(file), afterFirst, 'a second command changes no byte')

          const set = yield* runNotre({ bundle, home, cwd: home, args: ['config', 'set', 'draft-names.ask', 'press'] })
          assert.strictEqual(set.code, 0, set.stderr)
          const enable = yield* runNotre({ bundle, home, cwd: home, args: ['plugins', 'enable', 'draft-names'] })
          assert.strictEqual(enable.code, 0, enable.stderr)
          const written = Schema.decodeUnknownSync(Stored)(yield* fs.readFileString(file)).plugins.builtin['draft-names']
          assert.strictEqual(written?.config?.ask, 'press', 'the new value is in config.json')
          assert.strictEqual(written?.enabled, true, 'the plugin switch is on in config.json')
        }).pipe(Effect.provide(NodeServices.layer)),
      ),
    420_000,
  )

  it.live(
    'in a home profile the installation uses: the first command removes the key once, the second changes nothing, the new value goes to the profile',
    () =>
      Effect.scoped(
        Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem
          const path = yield* Path.Path
          const bundle = path.join(yield* servedBundle, 'notre.mjs')
          const home = yield* fs.makeTempDirectoryScoped({ prefix: 'retired-draft-names-profile-' })
          const profiles = path.join(home, 'profiles')
          yield* fs.makeDirectory(profiles, { recursive: true })
          const file = path.join(profiles, 'work.json')
          yield* fs.writeFileString(
            file,
            JSON.stringify({
              format: 'notrecode.profile',
              version: 1,
              name: 'work',
              config: { plugins: { builtin: { web: { config: { busyEnter: 'steer', draftNames: 'off' } } } } },
            }),
          )
          const env = { NOTRECODE_PROFILE: 'work' }

          const first = yield* runNotre({ bundle, home, cwd: home, env, args: ['plugins', 'list', '--json'] })
          assert.strictEqual(first.code, 0, first.stderr)
          const afterFirst = yield* fs.readFileString(file)
          const webAfterFirst = storedWeb(JSON.stringify(JSON.parse(afterFirst).config))
          assert.strictEqual(webAfterFirst?.draftNames, undefined, 'the saved draftNames is gone from the profile')
          assert.strictEqual(webAfterFirst?.busyEnter, 'steer', 'busyEnter is unchanged')
          assert.strictEqual((first.stdout + first.stderr).split(removed).length - 1, 1, 'the removal line is logged once')

          const second = yield* runNotre({ bundle, home, cwd: home, env, args: ['config', 'get', 'draft-names.ask', '--json'] })
          assert.strictEqual(second.code, 0, second.stderr)
          assert.strictEqual(yield* fs.readFileString(file), afterFirst, 'a second command changes no byte')

          // `--scope profile` names the file: the value goes to the profile, nowhere else.
          const set = yield* runNotre({ bundle, home, cwd: home, env, args: ['config', 'set', 'draft-names.ask', 'press', '--scope', 'profile'] })
          assert.strictEqual(set.code, 0, set.stderr)
          const enable = yield* runNotre({ bundle, home, cwd: home, env, args: ['plugins', 'enable', 'draft-names', '--in-profile'] })
          assert.strictEqual(enable.code, 0, enable.stderr)
          const inProfile = Schema.decodeUnknownSync(Stored)(JSON.stringify(JSON.parse(yield* fs.readFileString(file)).config)).plugins.builtin['draft-names']
          assert.strictEqual(inProfile?.config?.ask, 'press', 'the new value is in the profile')
          assert.strictEqual(inProfile?.enabled, true, 'the plugin switch is on in the profile')
        }).pipe(Effect.provide(NodeServices.layer)),
      ),
    420_000,
  )
})
