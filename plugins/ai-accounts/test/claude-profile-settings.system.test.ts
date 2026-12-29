import * as NodeServices from '@effect/platform-node/NodeServices'
import { assert, describe, it } from '@effect/vitest'
import { agentExternalAccount } from '@notrecode/agent-runtime-contracts/accounts'
import { Effect, FileSystem, Option, Path, Schedule, Schema } from 'effect'
import { SqlitePlatform } from '@notrecode/storage/platform-sqlite'
import { SqlClient } from 'effect/sql'
import { accountsAdd, accountsDisable } from '../src/contracts.ts'
import { accountsKernel } from './harness.ts'

/**
 * The allow-list a Claude turn hands its CLI lives in the account's own profile — the `CLAUDE_CONFIG_DIR` that account's
 * turns run in, under this plugin's `profilesRoot` — and never in the person's own `~/.claude`. Writing the owner's file
 * would change how their own Claude behaves outside notrecode, which nothing asks for: `prepareLease` writes only a
 * profile it owns, for a claude account, on this machine.
 */
const allowed = ['claude-opus-5-6', 'claude-haiku-5-5']

const Settings = Schema.Record(Schema.String, Schema.Json)
const decode = Schema.decodeUnknownSync(Schema.fromJsonString(Settings))

describe('the model allow-list written into a Claude profile', () => {
  it.live(
    'lands in the managed profile the turn leases, and leaves the owner’s own ~/.claude alone',
    () =>
      Effect.gen(function* () {
        const { kernel, profilesRoot } = yield* accountsKernel({
          accounts: { cli: { claude: { binary: '/nonexistent/claude', only: allowed } }, probeOnSelect: false },
        })
        const fs = yield* FileSystem.FileSystem
        const path = yield* Path.Path
        const own = path.join(process.env.HOME ?? '', '.claude', 'settings.json')
        const ownBefore = Option.getOrNull(yield* Effect.option(fs.readFileString(own)))
        yield* kernel.invoke(accountsAdd, { id: 'claude-1', kind: 'claude' })

        const lease = yield* kernel.invoke(agentExternalAccount, { agent: 'claude-code', threadId: 't1', exclude: [], model: 'claude-opus-5-6' })
        assert.strictEqual(lease.account, 'claude-1')
        const profileDir = path.join(profilesRoot, 'claude', 'claude-1')
        assert.strictEqual(lease.environment['CLAUDE_CONFIG_DIR'], profileDir, 'the profile the turn runs in is the one we wrote')

        assert.deepStrictEqual(decode(yield* fs.readFileString(path.join(profileDir, 'settings.json'))), {
          availableModels: allowed,
          enforceAvailableModels: true,
          fastMode: false,
          switchModelsOnFlag: false,
        })
        // The person's own Claude settings are theirs: same bytes before and after (or still absent).
        assert.strictEqual(Option.getOrNull(yield* Effect.option(fs.readFileString(own))), ownBefore, 'nothing is written into the owner’s own ~/.claude')
      }).pipe(Effect.provide(NodeServices.layer)),
    20_000,
  )

  /**
   * An account nobody has run yet has no settings.json at all, and a `claude` run beside us with its profile would then
   * offer every model: the list is written at every start, not only before a turn. An account that is off stays off.
   */
  it.live(
    'a start writes it into every enabled profile, without a turn, and leaves a disabled one without a file',
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem
        const path = yield* Path.Path
        // Read before the plugins are built: a start that wrote into the owner's own file would show up here, and the
        // comparison at the end sees it. Read after the writes, it could only compare them with themselves.
        const own = path.join(process.env.HOME ?? '', '.claude', 'settings.json')
        const ownBefore = Option.getOrNull(yield* Effect.option(fs.readFileString(own)))
        const { kernel, rebuild, profilesRoot } = yield* accountsKernel({
          accounts: { cli: { claude: { binary: '/nonexistent/claude', only: allowed } }, probeOnSelect: false },
        })
        yield* kernel.invoke(accountsAdd, { id: 'claude-a', kind: 'claude' })
        yield* kernel.invoke(accountsAdd, { id: 'claude-b', kind: 'claude' })
        // Added off: `accounts.add` writes an enabled profile at once, and a disabled one is left to the person.
        yield* kernel.invoke(accountsAdd, { id: 'claude-off', kind: 'claude', enabled: false })
        yield* kernel.invoke(accountsDisable, { account: 'claude-off' })

        // No turn and no lease: a server start, which is the same plugins built again over the same database.
        yield* rebuild

        const settings = (id: string) => path.join(profilesRoot, 'claude', id, 'settings.json')
        // The pass is forked at setup, so the file appears a moment after the plugins are built again.
        const read = (id: string) => Effect.option(Effect.map(fs.readFileString(settings(id)), decode))
        const eventually = (id: string) =>
          read(id).pipe(
            Effect.repeat({ schedule: Schedule.spaced('50 millis'), until: Option.isSome }),
            Effect.map(Option.getOrThrow),
            Effect.timeout('10 seconds'),
          )
        for (const id of ['claude-a', 'claude-b'])
          assert.deepStrictEqual(
            yield* eventually(id),
            { availableModels: allowed, enforceAvailableModels: true, fastMode: false, switchModelsOnFlag: false },
            `${id} carries the list, fast mode off and no flagged-turn fallback with no turn started`,
          )
        assert.isFalse(yield* fs.exists(settings('claude-off')), 'a disabled account keeps no file')
        assert.strictEqual(Option.getOrNull(yield* Effect.option(fs.readFileString(own))), ownBefore, 'a start writes nothing into the owner’s own ~/.claude')
      }).pipe(Effect.provide(NodeServices.layer)),
    20_000,
  )

  /**
   * The pass at a start and a lease can meet on one profile: both read the record, then one writes the file. Without a
   * lock per profile the second sees our values and records *them* as the earlier ones, and the person's settings are
   * gone for good. The two calls below do not interleave on the same profile today, so this test also passes without the
   * lock: it guards the shape of the record, it does not prove the race.
   */
  it.live(
    'two passes that meet on one profile record the person’s values, never our own',
    () =>
      Effect.gen(function* () {
        const { kernel, profilesRoot, database } = yield* accountsKernel({
          accounts: { cli: { claude: { binary: '/nonexistent/claude', only: allowed } }, probeOnSelect: false },
        })
        const fs = yield* FileSystem.FileSystem
        const path = yield* Path.Path
        yield* kernel.invoke(accountsAdd, { id: 'claude-p', kind: 'claude' })
        const profileDir = path.join(profilesRoot, 'claude', 'claude-p')
        yield* fs.makeDirectory(profileDir, { recursive: true })
        const theirs = { availableModels: ['claude-sonnet-9'], enforceAvailableModels: false }
        yield* fs.writeFileString(path.join(profileDir, 'settings.json'), `${JSON.stringify(theirs)}\n`)

        yield* Effect.forEach(
          [1, 2],
          () => kernel.invoke(agentExternalAccount, { agent: 'claude-code', threadId: 't', exclude: [], model: 'claude-opus-5-6' }),
          {
            concurrency: 'unbounded',
            discard: true,
          },
        )

        const rows = yield* Effect.provide(
          Effect.flatMap(
            SqlClient.SqlClient,
            sql => sql<{ readonly record: string }>`SELECT record FROM ai_accounts_claude_settings WHERE profile_dir = ${profileDir}`,
          ),
          SqlitePlatform.node({ filename: database }),
        )
        const record = rows[0] === undefined ? null : JSON.parse(rows[0].record)
        assert.deepStrictEqual(
          record?.before,
          {
            availableModels: { kind: 'held', present: true, value: ['claude-sonnet-9'] },
            enforceAvailableModels: { kind: 'held', present: true, value: false },
            fastMode: { kind: 'held', present: false },
            switchModelsOnFlag: { kind: 'held', present: false },
          },
          'the earlier values are the person’s, whatever order the two passes ran in',
        )
        assert.deepStrictEqual(decode(yield* fs.readFileString(path.join(profileDir, 'settings.json'))), {
          availableModels: allowed,
          enforceAvailableModels: true,
          fastMode: false,
          switchModelsOnFlag: false,
        })
      }).pipe(Effect.provide(NodeServices.layer)),
    20_000,
  )
})
