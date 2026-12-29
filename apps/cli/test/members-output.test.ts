import * as NodeServices from '@effect/platform-node/NodeServices'
import { assert, describe, it } from '@effect/vitest'
import { Effect, Schema, type Scope } from 'effect'
import { runCliIn } from '@notrecode/cli-testing'
import { scratch } from '@notrecode/cli-testing/scratch'

/**
 * `notre orgs list`, `notre members list` and `notre invites list` are generated commands whose whole screen is the `render`
 * spec their plugin declares (`plugins/members/src/exposures.ts`, `plugins/invites/src/plugin.ts`). The second pass of
 * the CLI output audit found three mismatches a person hits on a fresh installation: an empty `orgs list` said what
 * was off but not how to turn it on, `members list` listed five columns of ids (the plan's screen is `MEMBER ROLE
 * JOINED`), and an empty `invites list` printed both "no invitation." and "0 invitation(s) · revoke one with …", a count
 * of nothing beside the wrong next command. Every case here runs at the harness's 80 columns (`harness.ts`
 * `scriptedTerminal`), which is the width a pipe and a phone-sized window have.
 */
const live = (name: string, test: () => Effect.Effect<void, unknown, NodeServices.NodeServices | Scope.Scope>, timeout?: number) =>
  it.live(name, () => test().pipe(Effect.scoped, Effect.provide(NodeServices.layer), Effect.orDie), timeout)

/** The lines a person reads: the buffered output without the trailing newlines. */
const linesOf = (text: string): ReadonlyArray<string> =>
  text
    .split('\n')
    .filter(line => line !== '')
    .map(line => line.trimEnd())

/** One membership as `members.list` keeps it in `--json`: the fields the table shows, decoded at the boundary. */
const Membership = Schema.Struct({
  participant: Schema.String,
  role: Schema.String,
  project: Schema.NullOr(Schema.String),
  source: Schema.String,
})

describe('organizations, members and invites draw the screen their exposures declare', () => {
  live(
    'an installation with no organization says what is off and the one command that turns it on',
    () =>
      Effect.gen(function* () {
        const dirs = yield* scratch
        // Membership is multiplayer: off in the shipped default, on once a person turns it on. With it on and no
        // organization yet, the empty state is the one this test reads.
        const members = yield* runCliIn({ home: dirs.home, project: dirs.project, args: ['plugins', 'enable', 'members'] })
        assert.isTrue(members.success, members.output)
        const invites = yield* runCliIn({ home: dirs.home, project: dirs.project, args: ['plugins', 'enable', 'invites'] })
        assert.isTrue(invites.success, invites.output)
        const listed = yield* runCliIn({ home: dirs.home, project: dirs.project, args: ['orgs', 'list'] })
        assert.isTrue(listed.success, listed.output)
        assert.deepStrictEqual(linesOf(listed.stdout), ['no organizations: membership is off, everyone may do everything', 'next: notre orgs create <id>'])
        assert.strictEqual(listed.stderr, '', 'the empty state is the result, not a diagnostic')
        // `--json` is the operation's own output and the render spec never reaches it.
        const json = yield* runCliIn({ home: dirs.home, project: dirs.project, args: ['orgs', 'list', '--json'] })
        assert.isTrue(json.success, json.output)
        assert.strictEqual(json.stdout, '{\n  "enforced": false,\n  "orgs": []\n}\n')
      }),
    // Two in-process CLI boots of a full profile (the first also writes the exposed manifest), measured at 45 s on a
    // loaded machine.
    120_000,
  )

  live(
    'members list shows the member, its role and when it joined, with the participant id whole',
    () =>
      Effect.gen(function* () {
        const dirs = yield* scratch
        const enabled = yield* runCliIn({ home: dirs.home, project: dirs.project, args: ['plugins', 'enable', 'members'] })
        assert.isTrue(enabled.success, enabled.output)
        const created = yield* runCliIn({ home: dirs.home, project: dirs.project, args: ['orgs', 'create', 'acme'] })
        assert.isTrue(created.success, created.output)
        const listed = yield* runCliIn({ home: dirs.home, project: dirs.project, args: ['members', 'list', 'acme'] })
        assert.isTrue(listed.success, listed.output)
        const [header = '', ...rows] = linesOf(listed.stdout)
        assert.match(header, /^MEMBER\s+ROLE\s+JOINED$/u, 'the header names the three things a reader came for')
        // `orgs create` makes the caller an owner, so the org has at least one row: the id whole, its role, its join time.
        assert.isAtLeast(rows.length, 1, listed.output)
        const owner = rows[0] ?? ''
        assert.match(owner, /^local\s+owner\s+\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/u, `one row per member: ${listed.stdout}`)
        assert.notInclude(listed.stdout, '…', 'nothing a reader copies is cut: the id and the stamp are whole')
        assert.notInclude(listed.stdout, '--json', 'the human screen carries no hint about the machine one')
        // The JSON the audit keeps whole: the same rows, every field.
        const json = yield* runCliIn({ home: dirs.home, project: dirs.project, args: ['members', 'list', 'acme', '--json'] })
        assert.isTrue(json.success, json.output)
        const rowsJson = yield* Schema.decodeUnknownEffect(Schema.fromJsonString(Schema.Array(Membership)))(json.stdout)
        assert.deepInclude(rowsJson, { participant: 'local', role: 'owner', project: null, source: 'local' })
      }),
    // Two in-process CLI boots on one scratch home, measured at 3 s with the manifest already written.
    60_000,
  )

  live(
    'invites list on a thread nobody was invited to says so once and offers the invite command',
    () =>
      Effect.gen(function* () {
        const dirs = yield* scratch
        const members = yield* runCliIn({ home: dirs.home, project: dirs.project, args: ['plugins', 'enable', 'members'] })
        assert.isTrue(members.success, members.output)
        const enabled = yield* runCliIn({ home: dirs.home, project: dirs.project, args: ['plugins', 'enable', 'invites'] })
        assert.isTrue(enabled.success, enabled.output)
        const made = yield* runCliIn({ home: dirs.home, project: dirs.project, args: ['threads', 'new', 'invites screen'] })
        assert.isTrue(made.success, made.output)
        const thread = (made.stdout.split('\n')[0] ?? '').trimEnd()
        assert.isNotEmpty(thread, made.output)
        const listed = yield* runCliIn({ home: dirs.home, project: dirs.project, args: ['invites', 'list', thread] })
        assert.isTrue(listed.success, listed.output)
        assert.deepStrictEqual(linesOf(listed.stdout), [
          `no invitations on thread ${thread}`,
          'next: notre invites create <thread> --role member --target person',
        ])
        // The count line belongs to a table with rows in it: nothing was counted here.
        assert.notInclude(listed.stdout, 'invitation(s)')
        // `--json` keeps the thread the read answered: the render spec never reaches it.
        const json = yield* runCliIn({ home: dirs.home, project: dirs.project, args: ['invites', 'list', thread, '--json'] })
        assert.isTrue(json.success, json.output)
        assert.deepStrictEqual(JSON.parse(json.stdout), { thread, invites: [], maxUses: 10, ttlSeconds: 86400 })
      }),
    // Three in-process CLI boots on one scratch home, measured at 12 s.
    60_000,
  )
})
