import * as NodeServices from '@effect/platform-node/NodeServices'
import { assert, describe, it } from '@effect/vitest'
import { withInvocation } from '@notrecode/kernel/invocation'
import { Kernel } from '@notrecode/kernel/kernel-service'
import { human } from '@notrecode/kernel-test/invocation'
import { orgsCreate, threadsUnshare } from '@notrecode/members/contracts'
import { SqlitePlatform } from '@notrecode/storage-sqlite'
import { threadsCreate } from '@notrecode/threads/contracts'
import { Clock, Effect, FileSystem, Layer, Path, type Schema } from 'effect'
import { SqlClient } from 'effect/sql'
import { PluginControl } from '@notrecode/runtime-contracts/services'
import { distributionBuiltins, homeSharing, isBuiltinEnabled, local, type ProfileOptions, type Runtime, runtimeInfo } from '../src/index.ts'
import { peopleTables, sharingFromConfig, sharingHolds } from '../src/sharing.ts'
import { environment, platform, scratch } from './harness.ts'

/** The distribution's built-in entries, the runtime's and those its plugin packages carry. */
const builtinPlugins = await Effect.runPromise(distributionBuiltins().pipe(Effect.provide(NodeServices.layer)))

const session = <A, E>(options: {
  readonly home: string
  readonly profile?: ProfileOptions
  readonly use: Effect.Effect<A, E, Kernel | Runtime | PluginControl>
}) => options.use.pipe(Effect.provide(local(options.profile).pipe(Layer.provide(environment({ NOTRECODE_HOME: options.home })))))

/** The built-ins a second person needs and one person never calls: what a solo home leaves off (solo-and-team M1). */
const people = ['members', 'invites', 'comments']

/** The built-ins one person still needs alone: sign-in follows the bind, not the profile (M1). */
const solo = ['threads', 'participants', 'web-app', 'web-auth', 'drafts']

const loadedOn = (options: { readonly config?: Schema.Json; readonly before?: (home: string) => Effect.Effect<void, unknown, Kernel | Runtime> }) =>
  Effect.gen(function* () {
    const dirs = yield* scratch
    const profile = { project: dirs.project, pluginLoad: 'off' as const }
    if (options.before !== undefined) {
      yield* dirs.writeJson(dirs.installationFile, { sharing: true })
      yield* session({ home: dirs.home, profile, use: options.before(dirs.home) })
    }
    if (options.config !== undefined) yield* dirs.writeJson(dirs.installationFile, options.config)
    else if (options.before !== undefined) yield* dirs.writeJson(dirs.installationFile, {})
    return yield* session({
      home: dirs.home,
      profile,
      use: Effect.gen(function* () {
        const kernel = yield* Kernel

        return (yield* kernel.invoke(runtimeInfo, {})).plugins.builtin
      }),
    })
  }).pipe(Effect.provide(platform))

/**
 * Solo by default (solo-and-team M1, multiplayer M34): a home nobody shares loads none of the people built-ins, and the
 * first Share turns them on. An installation that already shares — its config names a people built-in, a token lets
 * another person in, or its database holds an organization, an invitation or a comment — keeps every
 * plugin exactly as it was before the upgrade, with no edit to its files.
 */
describe('sharing: solo by default', () => {
  it.live('a fresh home starts solo: no members, invitations or comments; sign-in and drafts stay', () =>
    Effect.gen(function* () {
      const loaded = yield* loadedOn({})
      for (const id of people) assert.notInclude(loaded, id, `${id} waits for the first Share`)
      for (const id of solo) assert.include(loaded, id, `${id} serves one person too`)
    }),
  )

  it.live('`sharing: true` in the installation turns every people built-in on', () =>
    Effect.gen(function* () {
      const loaded = yield* loadedOn({ config: { sharing: true } })
      for (const id of people) assert.include(loaded, id)
    }),
  )

  it.live('a people built-in the config switches on loads alone: enabling one plugin never turns sharing on (PR #82 review 2, point 1)', () =>
    Effect.gen(function* () {
      const loaded = yield* loadedOn({ config: { plugins: { builtin: { presence: { enabled: true }, 'share-links': { enabled: true } } } } })
      for (const id of ['presence', 'share-links']) assert.include(loaded, id, `${id} is on: its own switch says so`)
      for (const id of people) assert.notInclude(loaded, id, `${id} waits for the first Share`)
    }),
  )

  it.live('a server token for another person keeps them all: someone else already signs in here', () =>
    Effect.gen(function* () {
      const loaded = yield* loadedOn({
        config: {
          participant: { id: 'ada', kind: 'human' },
          server: { tokens: [{ token: 'secret:NOTRE_TEST_TOKEN_BOB', participant: { id: 'bob', kind: 'human' } }] },
        },
      })
      for (const id of people) assert.include(loaded, id)
    }),
  )

  it.live('a token for the owner alone, or for an agent, stays solo', () =>
    Effect.gen(function* () {
      const loaded = yield* loadedOn({
        config: {
          participant: { id: 'ada', kind: 'human' },
          server: {
            tokens: [
              { token: 'secret:NOTRE_TEST_TOKEN_ADA', participant: { id: 'ada', kind: 'human' } },
              { token: 'secret:NOTRE_TEST_TOKEN_BOT', participant: { id: 'bot', kind: 'agent' } },
            ],
          },
        },
      })
      for (const id of people) assert.notInclude(loaded, id)
    }),
  )

  it.live(
    'an organization in the database keeps them all, with nothing in the config',
    () =>
      Effect.gen(function* () {
        const loaded = yield* loadedOn({
          before: () =>
            Effect.gen(function* () {
              const kernel = yield* Kernel
              yield* kernel.invoke(orgsCreate, { id: 'acme', name: 'Acme' }).pipe(withInvocation(human('local', { correlationId: 'corr-sharing' })))
            }),
        })
        for (const id of people) assert.include(loaded, id)
      }),
    20_000,
  )

  it.live(
    'every table the database probe reads is one a shared home creates: a renamed table would silently read as solo',
    () =>
      Effect.gen(function* () {
        const dirs = yield* scratch
        yield* dirs.writeJson(dirs.installationFile, { sharing: true, plugins: { builtin: { 'share-links': { enabled: true } } } })
        const sqlite = yield* session({
          home: dirs.home,
          profile: { project: dirs.project, pluginLoad: 'off' },
          use: Effect.gen(function* () {
            const kernel = yield* Kernel
            // Members and invitations create their tables on first use, not at boot: one call each opens them.
            const owner = human('local', { correlationId: 'corr-sharing-tables' })
            yield* kernel.invoke(orgsCreate, { id: 'acme', name: 'Acme' }).pipe(withInvocation(owner))
            yield* kernel.invokeEncoded('invites.list', {}).pipe(withInvocation(owner))

            return (yield* kernel.invoke(runtimeInfo, {})).sqlite
          }),
        })
        const created = yield* Effect.flatMap(Effect.service(SqlClient.SqlClient), sql =>
          Effect.map(sql<{ readonly name: string }>`SELECT name FROM sqlite_master WHERE type = 'table'`, rows => new Set(rows.map(row => row.name))),
        ).pipe(Effect.provide(SqlitePlatform.node({ filename: sqlite, readonly: true })))
        for (const table of peopleTables) assert.isTrue(created.has(table), `${table} is created by a people built-in`)
      }).pipe(Effect.provide(platform)),
    20_000,
  )

  it.live('the team profile turns the team set on: sign-in, presence, comments, members, invitations and multiplayer', () =>
    Effect.gen(function* () {
      const team = ['web-auth', 'presence', 'comments', 'members', 'invites', 'multiplayer']
      const loaded = yield* loadedOn({ config: { sharing: true, profile: { default: 'team' } } })
      for (const id of team) assert.include(loaded, id, `${id} is in the team set`)
      const shared = yield* loadedOn({ config: { sharing: true } })
      assert.notInclude(shared, 'multiplayer', 'sharing alone leaves multiplayer to the team profile or its own switch')
    }),
  )

  it.live('the team profile only switches on what the person has not decided: a built-in the installation turns off stays off', () =>
    Effect.gen(function* () {
      const loaded = yield* loadedOn({
        config: { sharing: true, profile: { default: 'team' }, plugins: { builtin: { presence: { enabled: false }, multiplayer: { enabled: false } } } },
      })
      assert.notInclude(loaded, 'presence', 'switched off by hand in the installation file')
      assert.notInclude(loaded, 'multiplayer', 'switched off by hand in the installation file')
      for (const id of ['comments', 'members', 'invites']) assert.include(loaded, id, `${id} still comes with the team profile`)
    }),
  )

  it.live('an installation that switched multiplayer on by hand keeps it on, whatever profile it runs (M56)', () =>
    Effect.gen(function* () {
      // Multiplayer comes with the team profile and stays off in a solo one; an explicit switch from before M56 wins.
      for (const config of [
        { plugins: { builtin: { multiplayer: { enabled: true } } } },
        { sharing: true, profile: { default: 'minimal' }, plugins: { builtin: { multiplayer: { enabled: true } } } },
        { sharing: true, profile: { default: 'team' }, plugins: { builtin: { multiplayer: { enabled: true } } } },
      ])
        assert.include(yield* loadedOn({ config }), 'multiplayer', JSON.stringify(config))
      assert.notInclude(yield* loadedOn({ config: { sharing: true, profile: { default: 'minimal' } } }), 'multiplayer', 'a solo profile leaves it off')
    }),
  )

  it.live(
    'sharingHolds names every people row and every other person’s token: what switching back to solo would strand',
    () =>
      Effect.gen(function* () {
        const dirs = yield* scratch
        yield* dirs.writeJson(dirs.installationFile, {
          sharing: true,
          participant: { id: 'ada', kind: 'human' },
          server: {
            tokens: [
              { token: 'secret:NOTRE_TEST_TOKEN_ADA', participant: { id: 'ada', kind: 'human' } },
              { token: 'secret:NOTRE_TEST_TOKEN_BOB', participant: { id: 'bob', kind: 'human' } },
              { token: 'secret:NOTRE_TEST_TOKEN_BOT', participant: { id: 'bot', kind: 'agent' } },
            ],
          },
        })
        const holds = yield* session({
          home: dirs.home,
          profile: { project: dirs.project, pluginLoad: 'off' },
          use: Effect.gen(function* () {
            const kernel = yield* Kernel
            const control = yield* PluginControl
            assert.deepStrictEqual(yield* control.sharingHolds, [{ kind: 'token', id: 'bob' }], 'no row yet: only bob')
            yield* kernel.invoke(orgsCreate, { id: 'acme', name: 'Acme' }).pipe(withInvocation(human('local', { correlationId: 'corr-holds' })))
            return yield* control.sharingHolds
          }),
        })
        assert.deepStrictEqual(
          holds.filter(each => each.kind === 'data').map(each => each.id),
          ['members_orgs', 'members_memberships'],
        )
        assert.deepStrictEqual(
          holds.find(each => each.id === 'members_orgs'),
          { kind: 'data', id: 'members_orgs', count: 1 },
        )
      }).pipe(Effect.provide(platform)),
    20_000,
  )

  it.live('sharingHolds counts only what still shares: a revoked or expired invitation or link and a private thread hold nothing', () =>
    Effect.gen(function* () {
      const dirs = yield* scratch
      const sqlite = `${dirs.project}/holds.db`
      // sharingHolds reads the Effect Clock, so the rows' times are set from the same clock.
      const now = yield* Clock.currentTimeMillis
      const day = 86_400_000
      // The columns the probe reads, as the people built-ins create them; the rows a revoke, an expiry or Keep private
      // leave behind (none of them deletes), beside one live row of each.
      yield* Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient
        yield* sql`CREATE TABLE invites (id TEXT PRIMARY KEY, expires_at INTEGER NOT NULL, revoked_at INTEGER)`
        yield* sql`CREATE TABLE share_links (id TEXT PRIMARY KEY, expires_at INTEGER, revoked_at INTEGER)`
        yield* sql`CREATE TABLE members_invitations (id TEXT PRIMARY KEY, expires_at INTEGER NOT NULL, accepted_at INTEGER, revoked_at INTEGER)`
        yield* sql`CREATE TABLE members_threads (thread TEXT PRIMARY KEY, visibility TEXT NOT NULL)`
        yield* sql`INSERT INTO invites VALUES ('revoked', ${now + day}, ${now - 1}), ('expired', ${now - 1}, NULL)`
        yield* sql`INSERT INTO share_links VALUES ('revoked', NULL, ${now - 1}), ('expired', ${now - 1}, NULL)`
        yield* sql`INSERT INTO members_invitations VALUES ('revoked', ${now + day}, NULL, ${now - 1}), ('accepted', ${now + day}, ${now - 1}, NULL)`
        yield* sql`INSERT INTO members_invitations VALUES ('expired', ${now - 1}, NULL, NULL)`
        yield* sql`INSERT INTO members_threads VALUES ('t-private', 'private'), ('t-shared', 'shared')`
      }).pipe(Effect.provide(SqlitePlatform.node({ filename: sqlite })))
      const holdsNow = sharingHolds({
        config: { sqlite },
        database: SqlitePlatform.node({ filename: sqlite, readonly: true }),
      })
      assert.deepStrictEqual(yield* holdsNow, [], 'nothing left behind shares anything')
      yield* Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient
        yield* sql`INSERT INTO invites VALUES ('live', ${now + day}, NULL)`
        yield* sql`INSERT INTO share_links VALUES ('live', NULL, NULL), ('live-until', ${now + day}, NULL)`
        yield* sql`INSERT INTO members_invitations VALUES ('live', ${now + day}, NULL, NULL)`
      }).pipe(Effect.provide(SqlitePlatform.node({ filename: sqlite })))
      assert.deepStrictEqual(yield* holdsNow, [
        { kind: 'data', id: 'members_invitations', count: 1 },
        { kind: 'data', id: 'invites', count: 1 },
        { kind: 'data', id: 'share_links', count: 2 },
      ])
    }).pipe(Effect.provide(platform)),
  )

  it.live('sharingHolds counts only comments someone else wrote: the owner’s own comments and their agents’ leave the way back open', () =>
    Effect.gen(function* () {
      const dirs = yield* scratch
      const sqlite = `${dirs.project}/comments.db`
      const author = (id: string, kind = 'human', installation: string | null = null) => JSON.stringify({ id, kind, installation, name: id })
      const insert = (rows: ReadonlyArray<readonly [string, string | null, string, number | null]>) =>
        Effect.gen(function* () {
          const sql = yield* SqlClient.SqlClient
          for (const [id, parent, who, resolved] of rows)
            yield* sql`INSERT INTO comments (id, thread, parent, author, text, created_at, resolved_at) VALUES (${id}, 't', ${parent}, ${who}, 'words', 1, ${resolved})`
        }).pipe(Effect.provide(SqlitePlatform.node({ filename: sqlite })))
      yield* Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient
        yield* sql`CREATE TABLE comments (id TEXT PRIMARY KEY, thread TEXT NOT NULL, parent TEXT, author TEXT NOT NULL, text TEXT NOT NULL, created_at INTEGER NOT NULL, resolved_at INTEGER)`
      }).pipe(Effect.provide(SqlitePlatform.node({ filename: sqlite })))
      // The owner's own discussion, a reply to it, a resolved one and a note their agent left: nobody else wrote any of it.
      yield* insert([
        ['mine', null, author('ada'), null],
        ['mine-reply', 'mine', author('ada'), null],
        ['mine-done', null, author('ada'), 5],
        ['agent', null, author('assistant', 'agent'), null],
      ])
      const holdsNow = sharingHolds({
        config: { sqlite, participant: { id: 'ada', kind: 'human' } },
        database: SqlitePlatform.node({ filename: sqlite, readonly: true }),
      })
      assert.deepStrictEqual(yield* holdsNow, [], 'the owner alone commented: the home may go back to solo')
      // Bob answers in the owner's open discussion, and someone on another installation (the same id, elsewhere) wrote in
      // a discussion since resolved: both are someone else's words, and only the first discussion is still open.
      yield* insert([
        ['bob-reply', 'mine', author('bob'), null],
        ['peer', 'mine-done', author('ada', 'human', 'peer-1'), null],
      ])
      assert.deepStrictEqual(yield* holdsNow, [{ kind: 'data', id: 'comments', count: 2, open: 1 }])
    }).pipe(Effect.provide(platform)),
  )

  it.live('`sharing: false` wins over every signal, and an explicit switch still wins over it', () =>
    Effect.gen(function* () {
      const off = yield* loadedOn({ config: { sharing: false, plugins: { builtin: { presence: { enabled: true } } } } })
      for (const id of ['members', 'invites']) assert.notInclude(off, id)
      const comments = yield* loadedOn({ config: { sharing: false, plugins: { builtin: { comments: { enabled: true } } } } })
      assert.include(comments, 'comments', 'a switch a person wrote for one built-in is theirs')
    }),
  )
})

/**
 * Decided once (PR #82 review 2, point 2): the row-based recognition runs on the first boot of a home that does not say,
 * and its answer is kept in `sharing-recognised.json` beside config.json (never in it, so an older binary rolled back
 * still boots). Later boots and reloads read that answer; only `sharing start` / `sharing stop` change it afterwards.
 */
describe('sharing: decided once', () => {
  const recognisedOf = (home: string) =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem
      const path = yield* Path.Path
      const file = path.join(home, 'sharing-recognised.json')

      return (yield* fs.exists(file)) ? JSON.parse(yield* fs.readFileString(file)) : undefined
    })
  /** A database another home wrote while it shared: it holds one organization. */
  const sharedDatabase = Effect.gen(function* () {
    const other = yield* scratch
    yield* other.writeJson(other.installationFile, { sharing: true })
    return yield* session({
      home: other.home,
      profile: { project: other.project, pluginLoad: 'off' },
      use: Effect.gen(function* () {
        const kernel = yield* Kernel
        yield* kernel.invoke(orgsCreate, { id: 'acme', name: 'Acme' }).pipe(withInvocation(human('local', { correlationId: 'corr-shared-db' })))

        return (yield* kernel.invoke(runtimeInfo, {})).sqlite
      }),
    })
  })
  const statusOf = (options: { readonly home: string; readonly project: string }) =>
    session({
      home: options.home,
      profile: { project: options.project, pluginLoad: 'off' },
      use: Effect.gen(function* () {
        const kernel = yield* Kernel
        const control = yield* PluginControl

        return { sharing: yield* control.sharing, loaded: (yield* kernel.invoke(runtimeInfo, {})).plugins.builtin }
      }),
    })

  it.live(
    'a solo home with drop on makes a thread private, reboots and is still solo, also once its recorded answer is gone',
    () =>
      Effect.gen(function* () {
        const dirs = yield* scratch
        const fs = yield* FileSystem.FileSystem
        // Drop requires members, so members loads on this solo home and can write a thread's visibility.
        yield* dirs.writeJson(dirs.installationFile, { plugins: { builtin: { drop: { enabled: true } } } })
        const first = yield* session({
          home: dirs.home,
          profile: { project: dirs.project, pluginLoad: 'off' },
          use: Effect.gen(function* () {
            const kernel = yield* Kernel
            const control = yield* PluginControl
            const owner = human('local', { correlationId: 'corr-private-thread' })
            const thread = yield* kernel.invoke(threadsCreate, { title: 'mine' }).pipe(withInvocation(owner))
            yield* kernel.invoke(threadsUnshare, { thread: thread.id }).pipe(withInvocation(owner))

            return { sharing: yield* control.sharing, loaded: (yield* kernel.invoke(runtimeInfo, {})).plugins.builtin }
          }),
        })
        assert.isFalse(first.sharing.on)
        assert.include(first.loaded, 'members', 'drop requires it')
        assert.deepStrictEqual(
          yield* recognisedOf(dirs.home),
          { database: 'data/notrecode.sqlite', on: false },
          'the first boot of this build records what it recognised',
        )
        const again = yield* statusOf(dirs)
        assert.isFalse(again.sharing.on, 'the reboot reads the recorded answer')
        for (const id of ['invites', 'comments']) assert.notInclude(again.loaded, id)
        yield* fs.remove(`${dirs.home}/sharing-recognised.json`)
        const recognised = yield* statusOf(dirs)
        assert.deepStrictEqual(recognised.sharing, { on: false, reason: 'solo' }, 'a private thread is no sign of sharing: members_threads is not read')
        assert.deepStrictEqual(yield* recognisedOf(dirs.home), { database: 'data/notrecode.sqlite', on: false })
      }).pipe(Effect.provide(platform)),
    30_000,
  )

  it.live(
    'an upgraded home that holds an organization is recognised once, and the answer is recorded beside config.json, not in it',
    () =>
      Effect.gen(function* () {
        const dirs = yield* scratch
        yield* dirs.writeJson(dirs.installationFile, { sharing: true })
        yield* session({
          home: dirs.home,
          profile: { project: dirs.project, pluginLoad: 'off' },
          use: Effect.gen(function* () {
            const kernel = yield* Kernel
            yield* kernel.invoke(orgsCreate, { id: 'acme', name: 'Acme' }).pipe(withInvocation(human('local', { correlationId: 'corr-upgrade' })))
          }),
        })
        assert.isUndefined(yield* recognisedOf(dirs.home), 'a home whose setting decides recognises nothing')
        // The installation as an older build left it: an organization in the database and nothing in config.json.
        yield* dirs.writeJson(dirs.installationFile, {})
        const upgraded = yield* statusOf(dirs)
        assert.deepStrictEqual(upgraded.sharing, { on: true, reason: 'data', detail: 'members_orgs' })
        for (const id of people) assert.include(upgraded.loaded, id)
        assert.deepStrictEqual(yield* recognisedOf(dirs.home), { database: 'data/notrecode.sqlite', on: true, reason: 'data', detail: 'members_orgs' })
        const fs = yield* FileSystem.FileSystem
        assert.deepStrictEqual(JSON.parse(yield* fs.readFileString(dirs.installationFile)), {}, 'config.json is left as an older binary reads it')
      }).pipe(Effect.provide(platform)),
    30_000,
  )

  it.live(
    'an upgraded home that shared only because a people plugin was switched on keeps sharing, decided once (PR #82 review 2, finding 1)',
    () =>
      Effect.gen(function* () {
        const dirs = yield* scratch
        const fs = yield* FileSystem.FileSystem
        const switched = { plugins: { builtin: { presence: { enabled: true } } } }
        // An older build ran here with presence switched on: a database, no people row, no `sharing`, no recorded answer.
        yield* dirs.writeJson(dirs.installationFile, switched)
        const fresh = yield* statusOf(dirs)
        assert.isFalse(fresh.sharing.on, 'a home with no database yet is new: enabling presence there shares nothing')
        yield* fs.remove(`${dirs.home}/sharing-recognised.json`)
        const upgraded = yield* statusOf(dirs)
        assert.deepStrictEqual(upgraded.sharing, { on: true, reason: 'plugin', detail: 'presence' })
        for (const id of people) assert.include(upgraded.loaded, id, `${id} stays on, as the older build ran it`)
        assert.deepStrictEqual(yield* recognisedOf(dirs.home), { database: 'data/notrecode.sqlite', on: true, reason: 'plugin', detail: 'presence' })
        // Decided once: switching presence off later changes that plugin, never the recorded answer.
        yield* dirs.writeJson(dirs.installationFile, {})
        assert.deepStrictEqual((yield* statusOf(dirs)).sharing, { on: true, reason: 'plugin', detail: 'presence' })
      }).pipe(Effect.provide(platform)),
    30_000,
  )

  it.live(
    'a people plugin a project switches on never decides for the home: the recorded answer is the same whichever project boots first (PR #82 review 3)',
    () =>
      Effect.gen(function* () {
        const dirs = yield* scratch
        const fs = yield* FileSystem.FileSystem
        const trusted = { trust: { default: 'trusted' } }
        yield* dirs.writeJson(dirs.installationFile, trusted)
        // An older build ran this home: its database exists, no people row, no recorded answer.
        yield* statusOf(dirs)
        yield* fs.remove(`${dirs.home}/sharing-recognised.json`)
        yield* dirs.writeJson(dirs.projectFile, { plugins: { builtin: { presence: { enabled: true } } } })
        const switched = yield* statusOf(dirs)
        assert.include(switched.loaded, 'presence', 'the project switches its own plugin on')
        assert.deepStrictEqual(switched.sharing, { on: false, reason: 'solo' }, 'and shares nothing else of the home')
        assert.deepStrictEqual(yield* recognisedOf(dirs.home), { database: 'data/notrecode.sqlite', on: false })
        yield* fs.remove(`${dirs.home}/sharing-recognised.json`)
        const read = yield* homeSharing({ project: dirs.project }).pipe(Effect.provide(environment({ NOTRECODE_HOME: dirs.home })))
        assert.deepStrictEqual(read.sharing, { on: false, reason: 'solo' }, 'the CLI reads what the boot decides')
        // The home's own switch still counts, booted from a project that switches it off.
        yield* dirs.writeJson(dirs.installationFile, { ...trusted, plugins: { builtin: { presence: { enabled: true } } } })
        yield* dirs.writeJson(dirs.projectFile, { plugins: { builtin: { presence: { enabled: false } } } })
        assert.deepStrictEqual((yield* statusOf(dirs)).sharing, { on: true, reason: 'plugin', detail: 'presence' })
      }).pipe(Effect.provide(platform)),
    30_000,
  )

  it.live(
    'the recorded answer belongs to the database it was decided against: another database is recognised on its own (finding 3)',
    () =>
      Effect.gen(function* () {
        const dirs = yield* scratch
        const fs = yield* FileSystem.FileSystem
        yield* dirs.writeJson(dirs.installationFile, {})
        assert.isFalse((yield* statusOf(dirs)).sharing.on)
        assert.deepStrictEqual(yield* recognisedOf(dirs.home), { database: 'data/notrecode.sqlite', on: false })
        yield* fs.copyFile(yield* sharedDatabase, `${dirs.home}/data/other.sqlite`)
        yield* dirs.writeJson(dirs.installationFile, { sqlite: 'other.sqlite' })
        assert.deepStrictEqual((yield* statusOf(dirs)).sharing, { on: true, reason: 'data', detail: 'members_orgs' })
        assert.deepStrictEqual(yield* recognisedOf(dirs.home), { database: 'data/other.sqlite', on: true, reason: 'data', detail: 'members_orgs' })
      }).pipe(Effect.provide(platform)),
    30_000,
  )

  it.live(
    'a restore staged for the next start is swapped in before sharing is decided: its rows are what the boot recognises (finding 3)',
    () =>
      Effect.gen(function* () {
        const dirs = yield* scratch
        const fs = yield* FileSystem.FileSystem
        yield* dirs.writeJson(dirs.installationFile, {})
        assert.isFalse((yield* statusOf(dirs)).sharing.on)
        const sqlite = `${dirs.home}/data/notrecode.sqlite`
        // What `installation.restore` leaves for an archive without a recorded answer: the database staged, the answer gone.
        yield* fs.copyFile(yield* sharedDatabase, `${sqlite}.restore`)
        yield* fs.remove(`${dirs.home}/sharing-recognised.json`)
        assert.deepStrictEqual((yield* statusOf(dirs)).sharing, { on: true, reason: 'data', detail: 'members_orgs' })
        assert.deepStrictEqual(yield* recognisedOf(dirs.home), { database: 'data/notrecode.sqlite', on: true, reason: 'data', detail: 'members_orgs' })
      }).pipe(Effect.provide(platform)),
    30_000,
  )

  it.live('later boots read only the recorded answer: a recorded share loads the people built-ins on an empty home', () =>
    Effect.gen(function* () {
      const dirs = yield* scratch
      yield* dirs.writeJson(`${dirs.home}/sharing-recognised.json`, { database: 'data/notrecode.sqlite', on: true, detail: 'members_orgs' })
      const shared = yield* statusOf(dirs)
      assert.deepStrictEqual(shared.sharing, { on: true, reason: 'data', detail: 'members_orgs' })
      for (const id of people) assert.include(shared.loaded, id)
    }).pipe(Effect.provide(platform)),
  )

  it.live('the CLI’s pre-boot read (homeSharing) never writes the answer: only a boot records it', () =>
    Effect.gen(function* () {
      const dirs = yield* scratch
      const read = yield* homeSharing({ project: dirs.project }).pipe(Effect.provide(environment({ NOTRECODE_HOME: dirs.home })))
      assert.deepStrictEqual(read.sharing, { on: false, reason: 'solo' })
      assert.isUndefined(yield* recognisedOf(dirs.home))
      yield* dirs.writeJson(`${dirs.home}/sharing-recognised.json`, { database: 'data/notrecode.sqlite', on: true, detail: 'invites' })
      const recorded = yield* homeSharing({ project: dirs.project }).pipe(Effect.provide(environment({ NOTRECODE_HOME: dirs.home })))
      assert.deepStrictEqual(recorded.sharing, { on: true, reason: 'data', detail: 'invites' })
    }).pipe(Effect.provide(platform)),
  )
})

describe('the sharing rule', () => {
  const entry = (id: string) => {
    const found = builtinPlugins.find(each => each.id === id)
    assert.isDefined(found, `the distribution ships ${id}`)
    return found
  }
  const config = (fields: Partial<{ sharing: boolean; builtin: Record<string, { enabled?: boolean }>; tokens: ReadonlyArray<unknown> }>) => ({
    plugins: { builtin: fields.builtin ?? {} },
    ...(fields.sharing === undefined ? {} : { sharing: fields.sharing }),
  })

  it('marks the built-ins a second person needs, and nothing one person needs alone', () => {
    for (const id of people) assert.isTrue(entry(id).people, `${id} is for people`)
    for (const id of solo) assert.isUndefined(entry(id).people, `${id} serves one person`)
  })

  it('isBuiltinEnabled leaves a people built-in off while the installation is solo, unless its own switch says on', () => {
    assert.isTrue(isBuiltinEnabled(entry('members'), config({})), 'no resolved sharing: the legacy default, on')
    assert.isTrue(isBuiltinEnabled(entry('members'), config({ sharing: true })))
    assert.isFalse(isBuiltinEnabled(entry('members'), config({ sharing: false })))
    assert.isTrue(isBuiltinEnabled(entry('members'), config({ sharing: false, builtin: { members: { enabled: true } } })))
    assert.isTrue(isBuiltinEnabled(entry('threads'), config({ sharing: false })), 'a solo built-in is untouched')
  })

  it('reads the config signals in order: the team profile, the setting, then another person’s token', () => {
    const base = {
      participant: { id: 'ada', kind: 'human' as const },
      plugins: { builtin: {} },
      server: { tokens: [] },
    }
    assert.deepStrictEqual(sharingFromConfig({ config: { ...base, sharing: false } }), { on: false, reason: 'setting' })
    // The whole installation file, switches included, as the boot hands it over.
    const switchedOn = { ...base, plugins: { builtin: { multiplayer: { enabled: true } } } }
    const switchedOff = { ...base, plugins: { builtin: { members: { enabled: false } } } }
    assert.isNull(sharingFromConfig({ config: switchedOn }), 'a people switch turns that plugin on, never sharing (PR #82 review 2, point 1)')
    assert.isNull(sharingFromConfig({ config: switchedOff }), 'nor does a switch turning one off')
    assert.deepStrictEqual(sharingFromConfig({ config: { ...base, server: { tokens: [{ participant: { id: 'bob', kind: 'human' } }] } } }), {
      on: true,
      reason: 'tokens',
      detail: 'bob',
    })
    assert.isNull(sharingFromConfig({ config: base }))
    // The team profile switches every people built-in on, so it shares whatever the setting says (finding 2, D187).
    for (const sharing of [undefined, false])
      assert.deepStrictEqual(
        sharingFromConfig({ config: { ...base, ...(sharing === undefined ? {} : { sharing }), profile: { name: 'team', source: 'builtin' } } }),
        { on: true, reason: 'profile', detail: 'team' },
      )
    assert.deepStrictEqual(sharingFromConfig({ config: { ...base, sharing: false, profile: { name: 'team', source: 'missing' } } }), {
      on: false,
      reason: 'setting',
    })
    assert.isNull(sharingFromConfig({ config: { ...base, profile: { name: 'work', source: 'home' } } }), 'another profile is the plugins it switches')
  })
})
