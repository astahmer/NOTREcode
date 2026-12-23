import * as NodeServices from '@effect/platform-node/NodeServices'
import { assert, describe, it } from '@effect/vitest'
import { Effect, Schema } from 'effect'
import { type CliResult, runCliIn } from '@notrecode/cli-testing'
import { recordOutput } from '@notrecode/cli-testing/recording'
import { scratch } from '@notrecode/cli-testing/scratch'

const CreatedThread = Schema.fromJsonString(Schema.Struct({ id: Schema.String }))

/** Ids and codes differ per run; the recording keeps their shape only. */
const stable = (text: string) =>
  text.replace(/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/gu, '<id>').replace(/mi_[A-Za-z0-9_-]+/gu, 'mi_<code>')

describe('notre orgs / members / threads share', () => {
  it.live(
    'enable, create an organization, add members, roles, an invitation, share and unshare a thread, and the sole-owner refusal: one recorded session',
    () =>
      Effect.gen(function* () {
        const dirs = yield* scratch
        const transcript: Array<string> = []
        const notre = (args: ReadonlyArray<string>) =>
          Effect.gen(function* () {
            const result: CliResult = yield* runCliIn({ home: dirs.home, project: dirs.project, args })

            const rendered = result.failure === undefined ? result.output : `${result.output}error: ${result.failure.message}\nhint: ${result.failure.hint}\n`
            transcript.push(`$ notre ${args.map(arg => (arg.includes(' ') || arg.includes('{') ? `'${arg}'` : arg)).join(' ')}\n${rendered}`)
            return result
          })
        const said = (result: CliResult) => `${result.output}${result.failure?.message ?? ''}\n${result.failure?.hint ?? ''}`

        const enabled = yield* notre(['plugins', 'enable', 'members'])
        assert.isTrue(enabled.success, enabled.output)
        const before = yield* notre(['members', 'me'])
        assert.include(before.stdout, 'membership is off')
        const created = yield* notre(['orgs', 'create', 'acme', '--name', 'Acme'])
        assert.include(created.stdout, 'organization acme created; you are its owner (the default organization)')
        yield* notre(['members', 'add', 'acme', 'alice', '--role', 'member', '--name', 'Alice'])
        yield* notre(['orgs', 'roles', 'set', 'acme', 'reader', '--operations', 'messages.list', '--operations', 'threads.get'])
        yield* notre(['members', 'add', 'acme', 'bob', '--role', 'reader'])
        const listed = yield* notre(['members', 'list', 'acme'])
        assert.include(listed.stdout, 'reader')
        yield* notre(['orgs', 'roles', 'list', 'acme'])
        const invited = yield* notre(['members', 'invite', 'acme', '--role', 'viewer'])
        assert.match(invited.stdout, /mi_[A-Za-z0-9_-]+/u)

        const thread = yield* notre(['threads', 'new', 'Release plan', '--json'])
        const threadId = Schema.decodeUnknownSync(CreatedThread)(thread.stdout).id
        const unshared = yield* notre(['threads', 'unshare', threadId])
        assert.include(unshared.stdout, 'private in acme')
        const shared = yield* notre(['threads', 'share', threadId, '--with', 'bob', '--rights', 'read'])
        assert.include(shared.stdout, 'bob: read')
        yield* notre(['threads', 'access', threadId])

        const sole = yield* notre(['members', 'remove', 'acme', 'local', '--yes'])
        assert.isFalse(sole.success)
        assert.include(said(sole), 'local is the sole owner of acme')
        yield* notre(['orgs', 'get', 'acme'])
        yield* notre(['orgs', 'list'])

        yield* recordOutput({
          directory: 'apps/cli/artifacts',
          name: 'members-session',
          command:
            'notre orgs / members / threads share … (one session: enable, organization, members, custom role, invitation, private thread with a grant, sole-owner refusal)',
          text: stable(transcript.join('\n')),
          replace: [[dirs.root, '<tmp>']],
        })
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
    // Each of the 16 commands boots a runtime (config, SQLite) on a temp home: 2.7 s idle, 24 s at load average 93.
    60_000,
  )
})
