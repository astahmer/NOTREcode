import * as NodeServices from '@effect/platform-node/NodeServices'
import { assert, describe, it } from '@effect/vitest'
import { type CliResult, runCliIn } from '@notrecode/cli-plugin/testing'
import { recordOutput } from '@notrecode/cli-plugin/testing/recording'
import { scratch } from '@notrecode/cli-plugin/testing/scratch'
import { Effect, Path, Schema } from 'effect'
import { orgsRulesSet } from '../src/contracts.ts'

/**
 * Project rules on the command line (multiplayer D70–D72): `notre orgs rules set` asks first (at a terminal the question says the
 * rule applies to new threads only), a new thread of the project carries the team's grant marked as coming from the rule, and
 * `notre threads keep-private` takes it back. Recorded as `plugins/members/artifacts/project-rules-session.txt`.
 */

const CreatedThread = Schema.fromJsonString(Schema.Struct({ id: Schema.String }))

/** Ids differ per run; the recording keeps their shape only. */
const stable = (text: string) => text.replace(/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/gu, '<id>')

describe('notre orgs rules / threads keep-private', () => {
  it.live(
    'a rule is set after a confirmation that names new threads only, shares a new thread of its project, and Keep private takes it back: one recorded session',
    () =>
      Effect.gen(function* () {
        const dirs = yield* scratch
        const transcript: Array<string> = []
        const notre = (args: ReadonlyArray<string>) =>
          Effect.gen(function* () {
            const result: CliResult = yield* runCliIn({ home: dirs.home, project: dirs.project, args })

            const rendered = result.failure === undefined ? result.output : `${result.output}error: ${result.failure.message}\nhint: ${result.failure.hint}\n`
            transcript.push(`$ notre ${args.map(arg => (arg.includes(' ') ? `'${arg}'` : arg)).join(' ')}\n${rendered}`)
            return result
          })
        const said = (result: CliResult) => `${result.output}${result.failure?.message ?? ''}\n${result.failure?.hint ?? ''}`

        yield* notre(['plugins', 'enable', 'members'])
        yield* notre(['orgs', 'create', 'acme', '--name', 'Acme'])
        yield* notre(['orgs', 'projects', 'add', 'acme', 'api'])
        yield* notre(['orgs', 'create', 'backend', '--name', 'Backend'])
        yield* notre(['members', 'add', 'backend', 'bob', '--role', 'member', '--name', 'Bob'])

        // Without --yes the command asks first: at a terminal the question is the operation's description, which says the
        // rule applies to new threads only; off one (this recording) it refuses and names --yes.
        assert.include(orgsRulesSet.description, 'Applies to new threads only')
        const asked = yield* notre(['orgs', 'rules', 'set', 'backend', 'api', '--role', 'commenter'])
        assert.isFalse(asked.success, asked.output)
        assert.include(said(asked), '--yes')
        const set = yield* notre(['orgs', 'rules', 'set', 'backend', 'api', '--role', 'commenter', '--yes'])
        assert.isTrue(set.success, said(set))
        assert.include(set.stdout, 'existing threads are not touched')
        const listed = yield* notre(['orgs', 'rules', 'list'])
        assert.include(listed.stdout, 'backend')

        const created = yield* notre(['ops', 'run', 'threads.create', '--input', '{"title":"Fix login","project":"api"}', '--json'])
        assert.isTrue(created.success, said(created))
        const thread = Schema.decodeUnknownSync(CreatedThread)(created.stdout).id
        const access = yield* notre(['threads', 'access', thread])
        assert.include(access.stdout, 'project rule')

        const kept = yield* notre(['threads', 'keep-private', thread])
        assert.isTrue(kept.success, said(kept))
        assert.include(kept.stdout, 'project rules will not share it again')
        yield* notre(['orgs', 'rules', 'remove', 'backend', 'api', '--yes'])

        yield* recordOutput({
          directory: (yield* Path.Path).resolve(import.meta.dirname, '..', 'artifacts'),
          name: 'project-rules-session',
          command: 'notre orgs rules … / threads keep-private (one session: a confirmed rule, a new thread it shares, Keep private, removal)',
          text: stable(transcript.join('\n')),
          replace: [
            [dirs.home, '<home>'],
            [dirs.project, '<project>'],
          ],
        })
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
    // Each command boots a runtime (config, SQLite) on a temp home.
    120_000,
  )
})
