import * as NodeServices from '@effect/platform-node/NodeServices'
import { assert, describe, it } from '@effect/vitest'
import { Config, Effect, Option, Schema } from 'effect'
import { type CliResult, runCliIn } from '@notrecode/cli-testing'
import { recordOutput } from '@notrecode/cli-testing/recording'
import { scratch, type Scratch } from '@notrecode/cli-testing/scratch'

/** A 1×1 PNG: real image bytes whose magic bytes say `image/png`. */
const pngBase64 = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg=='

const ProfileJson = Schema.fromJsonString(Schema.Struct({ participant: Schema.String, avatar: Schema.NullOr(Schema.Struct({ hash: Schema.String })) }))
const decodeProfile = Schema.decodeUnknownSync(ProfileJson)

const placeholders = (dirs: Scratch, user: string): ReadonlyArray<readonly [string, string]> => [
  [dirs.home, '<home>'],
  [dirs.project, '<project>'],
  ...(user === '' ? [] : [[user, '<user>'] as const]),
]

const line = (command: string, result: CliResult) => `$ ${command}\n${result.output.trimEnd()}`

/**
 * The generated `participants` commands against a real `notre` on a scratch home: `get` answers the caller's default
 * profile, `set` edits its name, color and avatar, `avatar` serves the content-addressed bytes back, and `resolve`
 * names a page of ids in the order it was given. Recorded under `plugins/participants/artifacts/participants-session.txt` with
 * `NOTRECODE_SCREENSHOTS=1`.
 */
describe('participant profiles in the CLI', () => {
  it.live(
    'get answers the caller profile, set edits name, color and avatar, and resolve names a page of ids in order',
    () =>
      Effect.gen(function* () {
        const dirs = yield* scratch
        const user = Option.getOrElse(yield* Config.option(Config.String('USER')), () => '')
        const run = (args: ReadonlyArray<string>) => runCliIn({ home: dirs.home, project: dirs.project, args })

        const before = yield* run(['participants', 'get'])
        assert.isTrue(before.success, before.output)
        assert.include(before.stdout, 'human:local')
        assert.include(before.stdout, 'default')

        const set = yield* run(['participants', 'set', '--name', 'Alice B', '--color', 'green'])
        assert.isTrue(set.success, set.output)
        assert.include(set.stdout, 'Alice B')

        const avatarInput = JSON.stringify({ mediaType: 'image/png', base64: pngBase64 })
        const withAvatar = yield* run(['participants', 'set', '--input', JSON.stringify({ avatar: JSON.parse(avatarInput) })])
        assert.isTrue(withAvatar.success, withAvatar.output)
        const stored = decodeProfile((yield* run(['participants', 'get', '--json'])).stdout)
        const hash = stored.avatar?.hash ?? ''
        assert.match(hash, /^sha256:[0-9a-f]{64}$/u)

        const avatar = yield* run(['participants', 'avatar', hash])
        assert.isTrue(avatar.success, avatar.output)
        assert.include(avatar.stdout, 'image/png')

        const after = yield* run(['participants', 'get'])
        assert.isTrue(after.success, after.output)
        assert.include(after.stdout, 'Alice B · human:local · custom')

        const resolved = yield* run(['participants', 'resolve', '--ids', 'local', '--ids', 'agent:librarian'])
        assert.isTrue(resolved.success, resolved.output)
        assert.deepStrictEqual(resolved.stdout.trimEnd().split('\n'), ['Alice B · human:local', 'librarian · agent:agent:librarian'])

        yield* recordOutput({
          directory: 'apps/cli/artifacts',
          name: 'participants-session',
          command: 'notre participants get|set|avatar|resolve (one session)',
          text: [
            line('notre participants get', before),
            line('notre participants set --name "Alice B" --color green', set),
            line(`notre participants set --input '{"avatar":{"mediaType":"image/png","base64":"…"}}'   # a 1×1 PNG`, withAvatar),
            line('notre participants avatar <avatar-hash>', avatar),
            line('notre participants get', after),
            line('notre participants resolve --ids local --ids agent:librarian', resolved),
          ].join('\n\n'),
          replace: [...placeholders(dirs, user), [hash, '<avatar-hash>'] as const],
        })
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
    45_000,
  )
})
