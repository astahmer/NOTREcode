import * as NodeServices from '@effect/platform-node/NodeServices'
import { assert, describe, it } from '@effect/vitest'
import { withInvocation } from '@notrecode/kernel/invocation'
import { Kernel } from '@notrecode/kernel/kernel-service'
import { runtimeInfo } from '@notrecode/runtime'
import { Effect, FileSystem, Path, Schema } from 'effect'
import { InstallationConfigFile } from '@notrecode/runtime/config'
import { sharingStart, sharingStatus, sharingStop } from '../src/contracts.ts'
import { scratch, session } from './harness.ts'

// Each test boots a runtime (SQLite, built-ins): seconds, not milliseconds.
const boots = 30_000

/** What these tests read of the encoded answers they get from other plugins' operations. */
const Identified = Schema.Struct({ id: Schema.String })
const decodeIdentified = Schema.decodeUnknownSync(Identified)
const decodeTitled = Schema.decodeUnknownSync(Schema.Struct({ title: Schema.String }))
const decodeInvited = Schema.decodeUnknownSync(Schema.Struct({ invite: Identified }))
const decodeListed = Schema.decodeUnknownSync(Schema.Struct({ comments: Schema.Array(Identified) }))

const loaded = Effect.flatMap(Effect.service(Kernel), kernel => Effect.map(kernel.invoke(runtimeInfo, {}), info => info.plugins.builtin))

/**
 * The first Share (multiplayer M34): a solo home says what one click turns on before it does, then writes `sharing: true`
 * and loads the people built-ins live, in the same process; a second click writes nothing.
 */
describe('sharing: the first Share', () => {
  it.live(
    'a solo home lists what sharing adds, and sharing.start loads it live and writes one key',
    () =>
      Effect.gen(function* () {
        const dirs = yield* scratch
        const fs = yield* FileSystem.FileSystem
        const path = yield* Path.Path
        yield* session({
          home: dirs.home,
          use: Effect.gen(function* () {
            const kernel = yield* Kernel
            const before = yield* kernel.invoke(sharingStatus, {})
            assert.deepStrictEqual([before.on, before.reason], [false, 'solo'])
            // The indicator's sentence (M36): Settings and `notre status` print it as is.
            assert.strictEqual(before.summary, 'Solo: only you use this installation')
            assert.includeMembers(
              before.adds.map(each => each.id),
              ['members', 'invites', 'comments'],
            )
            assert.notInclude(yield* loaded, 'invites')

            const started = yield* kernel.invoke(sharingStart, {})
            assert.deepStrictEqual(
              started.files.map(each => each.change),
              ['sharing = true'],
            )
            assert.include(started.generation?.added ?? [], 'invites', 'the people built-ins load in this process, no restart')
            assert.deepStrictEqual([started.status.on, started.status.reason, started.status.adds], [true, 'setting', []])
            assert.strictEqual(started.status.summary, 'Shared: sharing is turned on for this installation')
            assert.includeMembers([...(yield* loaded)], ['members', 'invites', 'comments'])

            const again = yield* kernel.invoke(sharingStart, {})
            assert.deepStrictEqual([again.files, again.generation], [[], null], 'a second Share writes and reloads nothing')
          }),
        })
        const written = JSON.parse(yield* fs.readFileString(path.join(dirs.home, 'config.json')))
        assert.strictEqual(written.sharing, true)
      }).pipe(Effect.provide(NodeServices.layer)),
    boots,
  )

  it.live(
    'a people plugin switched on loads alone: the home stays solo, and Share still lists what it adds (PR #82 review 2, point 1)',
    () =>
      Effect.gen(function* () {
        const dirs = yield* scratch
        const fs = yield* FileSystem.FileSystem
        const path = yield* Path.Path
        yield* fs.makeDirectory(dirs.home, { recursive: true })
        yield* fs.writeFileString(path.join(dirs.home, 'config.json'), JSON.stringify({ plugins: { builtin: { presence: { enabled: true } } } }))
        yield* session({
          home: dirs.home,
          use: Effect.gen(function* () {
            const kernel = yield* Kernel
            const status = yield* kernel.invoke(sharingStatus, {})
            assert.deepStrictEqual([status.on, status.reason, status.mode, status.summary], [false, 'solo', 'solo', 'Solo: only you use this installation'])
            assert.includeMembers(
              status.adds.map(each => each.id),
              ['members', 'invites', 'comments'],
            )
            assert.notInclude(
              status.adds.map(each => each.id),
              'presence',
              'already on by its own switch',
            )
            const running = yield* loaded
            assert.include(running, 'presence')
            for (const id of ['members', 'invites', 'comments']) assert.notInclude(running, id)
          }),
        })
      }).pipe(Effect.provide(NodeServices.layer)),
    boots,
  )

  it.live(
    'an organization in the database keeps every people built-in after the upgrade, with nothing in the config',
    () =>
      Effect.gen(function* () {
        const dirs = yield* scratch
        const fs = yield* FileSystem.FileSystem
        const path = yield* Path.Path
        const installation = path.join(dirs.home, 'config.json')
        yield* fs.makeDirectory(dirs.home, { recursive: true })
        // Before the upgrade: the people built-ins were on by default and a person made an organization.
        yield* fs.writeFileString(installation, JSON.stringify({ sharing: true }))
        yield* session({
          home: dirs.home,
          use: Effect.flatMap(Kernel, kernel =>
            kernel
              .invokeEncoded('orgs.create', { id: 'acme', name: 'Acme' })
              .pipe(withInvocation({ participant: { id: 'local', kind: 'human' }, scope: {}, correlationId: 'sharing-data' })),
          ),
        })
        // After it: the same file as before M34, which says nothing about sharing; the database alone keeps them on.
        yield* fs.writeFileString(installation, '{}')
        yield* session({
          home: dirs.home,
          use: Effect.gen(function* () {
            const kernel = yield* Kernel
            const status = yield* kernel.invoke(sharingStatus, {})
            assert.deepStrictEqual([status.on, status.reason, status.adds], [true, 'data', []])
            assert.strictEqual(status.summary, 'Shared: this installation holds people data (members_orgs)')
            assert.includeMembers([...(yield* loaded)], ['members', 'invites', 'comments'])
            // An explicit Share always writes the decision (PR #82 review 2, point 2), even where a recognition answered.
            const started = yield* kernel.invoke(sharingStart, {})
            assert.deepStrictEqual(
              started.files.map(each => each.change),
              ['sharing = true'],
            )
          }),
        })
        assert.strictEqual(JSON.parse(yield* fs.readFileString(installation)).sharing, true)
      }).pipe(Effect.provide(NodeServices.layer)),
    boots,
  )
})

const owner = withInvocation({ participant: { id: 'local', kind: 'human' }, scope: {}, correlationId: 'sharing-team' })

/**
 * The file at `file` decodes strictly (as `config.ts` does) under today's schema, which is the one an M60 binary had again
 * since `profile.joined` left (PR #82 review 2, point 5): a binary rolled back boots on it.
 */
const m60Accepts = (file: string) =>
  Effect.flatMap(Effect.service(FileSystem.FileSystem), fs =>
    Effect.map(fs.readFileString(file), text => {
      const decoded = Schema.decodeUnknownExit(InstallationConfigFile)(JSON.parse(text), { onExcessProperty: 'error' })
      assert.isTrue(decoded._tag === 'Success', `an older binary accepts ${text}`)
    }),
  )

const readConfig = (file: string) => Effect.flatMap(Effect.service(FileSystem.FileSystem), fs => Effect.map(fs.readFileString(file), text => JSON.parse(text)))

/**
 * The team profile and the way back (multiplayer M42, solo-and-team M3–M5): one switch writes `sharing` and the `team`
 * profile, never a list of plugin switches; the way back is refused while anything another person relies on is here, and
 * otherwise unloads the people built-ins live while threads stay.
 */
describe('sharing: the team profile and back to solo', () => {
  it.live(
    'sharing.start --team writes sharing and the team profile, and loads sign-in, presence, comments, members, invites and multiplayer live',
    () =>
      Effect.gen(function* () {
        const dirs = yield* scratch
        const path = yield* Path.Path
        yield* session({
          home: dirs.home,
          use: Effect.gen(function* () {
            const kernel = yield* Kernel
            const started = yield* kernel.invoke(sharingStart, { team: true })
            assert.deepStrictEqual(
              started.files.map(each => each.change),
              ['sharing = true', 'profile.default = team'],
            )
            assert.includeMembers([...(started.generation?.added ?? [])], ['members', 'invites', 'comments', 'presence', 'multiplayer'])
            assert.deepStrictEqual([started.status.on, started.status.mode, started.status.profile], [true, 'team', 'team'])
            assert.strictEqual(started.status.summary, 'Shared: the team profile is on for this installation')
            assert.includeMembers([...(yield* loaded)], ['web-auth', 'members', 'invites', 'comments', 'presence', 'multiplayer'])

            const again = yield* kernel.invoke(sharingStart, { team: true })
            assert.deepStrictEqual([again.files, again.generation], [[], null], 'a second team Share writes and reloads nothing')
          }),
        })
        const written = yield* readConfig(path.join(dirs.home, 'config.json'))
        assert.deepStrictEqual(written, { sharing: true, profile: { default: 'team' } }, 'the profile owns the plugin set: no switch is written')
      }).pipe(Effect.provide(NodeServices.layer)),
    boots,
  )

  it.live(
    'sharing.start --team never replaces a default profile the person chose: it refuses and writes nothing, unless that is minimal',
    () =>
      Effect.gen(function* () {
        const dirs = yield* scratch
        const fs = yield* FileSystem.FileSystem
        const path = yield* Path.Path
        const installation = path.join(dirs.home, 'config.json')
        const config = JSON.stringify({ profile: { default: 'full' } })
        yield* fs.makeDirectory(dirs.home, { recursive: true })
        yield* fs.writeFileString(installation, config)
        yield* session({
          home: dirs.home,
          use: Effect.gen(function* () {
            const kernel = yield* Kernel
            const refused = yield* Effect.flip(kernel.invoke(sharingStart, { team: true }))
            assert.strictEqual(refused._tag, 'PluginOperationFailed')
            assert.include(refused.message, 'full')
            assert.notInclude(yield* loaded, 'members', 'a refused team Share loads nothing')
          }),
        })
        assert.strictEqual(yield* fs.readFileString(installation), config, 'the chosen profile stays the default')

        yield* fs.writeFileString(installation, JSON.stringify({ profile: { default: 'minimal' } }))
        yield* session({
          home: dirs.home,
          use: Effect.gen(function* () {
            const started = yield* (yield* Kernel).invoke(sharingStart, { team: true })
            assert.deepStrictEqual(
              started.files.map(each => each.change),
              ['sharing = true', 'profile.default = team (was minimal)'],
              'minimal changes nothing, so the team profile may take its place',
            )
          }),
        })
      }).pipe(Effect.provide(NodeServices.layer)),
    boots,
  )

  // M64 (D155): `notre profiles use minimal` writes the solo set's name (the config plugin's test proves the way back it
  // takes first); the next Share drops that name, so a shared home never claims the solo set. Nothing else is touched.
  it.live(
    'a minimal default the person wrote leaves with the next Share, so a shared home never claims the solo set',
    () =>
      Effect.gen(function* () {
        const dirs = yield* scratch
        const fs = yield* FileSystem.FileSystem
        const path = yield* Path.Path
        const installation = path.join(dirs.home, 'config.json')
        yield* fs.makeDirectory(dirs.home, { recursive: true })
        yield* fs.writeFileString(installation, JSON.stringify({ sharing: false, profile: { default: 'minimal' } }))
        yield* session({
          home: dirs.home,
          use: Effect.gen(function* () {
            const kernel = yield* Kernel
            const solo = yield* kernel.invoke(sharingStatus, {})
            assert.deepStrictEqual([solo.mode, solo.profile], ['solo', 'minimal'])
            const started = yield* kernel.invoke(sharingStart, {})
            assert.deepStrictEqual(
              started.files.map(each => each.change),
              ['sharing = true', 'profile.default removed (minimal is the solo set)'],
            )
            assert.deepStrictEqual([started.status.mode, started.status.profile], ['shared', null])
          }),
        })
        assert.deepStrictEqual(yield* readConfig(installation), { sharing: true })
      }).pipe(Effect.provide(NodeServices.layer)),
    boots,
  )

  it.live(
    'a home already shared by `sharing: true` becomes a team home with one more key',
    () =>
      Effect.gen(function* () {
        const dirs = yield* scratch
        const fs = yield* FileSystem.FileSystem
        const path = yield* Path.Path
        yield* fs.makeDirectory(dirs.home, { recursive: true })
        yield* fs.writeFileString(path.join(dirs.home, 'config.json'), JSON.stringify({ sharing: true }))
        yield* session({
          home: dirs.home,
          use: Effect.gen(function* () {
            const kernel = yield* Kernel
            const started = yield* kernel.invoke(sharingStart, { team: true })
            assert.deepStrictEqual(
              started.files.map(each => each.change),
              ['profile.default = team'],
            )
            assert.include(started.generation?.added ?? [], 'multiplayer')
            assert.strictEqual(started.status.mode, 'team')
          }),
        })
      }).pipe(Effect.provide(NodeServices.layer)),
    boots,
  )

  it.live(
    'sharing.stop on a team home turns off what the team profile turned on, keeps the switch the person turned on and every thread',
    () =>
      Effect.gen(function* () {
        const dirs = yield* scratch
        const fs = yield* FileSystem.FileSystem
        const path = yield* Path.Path
        yield* fs.makeDirectory(dirs.home, { recursive: true })
        yield* fs.writeFileString(
          path.join(dirs.home, 'config.json'),
          JSON.stringify({ sharing: true, profile: { default: 'team' }, plugins: { builtin: { comments: { enabled: true } } } }),
        )
        yield* session({
          home: dirs.home,
          use: Effect.gen(function* () {
            const kernel = yield* Kernel
            const thread = decodeIdentified(yield* kernel.invokeEncoded('threads.create', { title: 'kept' }).pipe(owner))
            const before = yield* kernel.invoke(sharingStatus, {})
            assert.deepStrictEqual([before.mode, before.holds], ['team', []], 'a thread is not people data')

            const stopped = yield* kernel.invoke(sharingStop, {})
            // M55: comments is the person's own switch, not the team profile's, so the way back leaves it where they put it.
            assert.sameMembers(
              stopped.files.map(each => each.change),
              ['sharing = false', 'profile.default removed'],
            )
            assert.deepStrictEqual(stopped.kept, [{ id: 'comments', label: 'comments stays on: you switched it on in config.json' }])
            assert.includeMembers([...(stopped.generation?.removed ?? [])], ['members', 'invites', 'presence', 'multiplayer'])
            // M61: the solo set has a name, `minimal`, so the way back says which profile it returns to.
            assert.deepStrictEqual([stopped.status.on, stopped.status.mode, stopped.status.profile], [false, 'solo', 'minimal'])
            assert.strictEqual(stopped.status.summary, 'Solo: sharing is turned off for this installation')
            const now = yield* loaded
            for (const id of ['members', 'invites', 'presence', 'multiplayer']) assert.notInclude(now, id, `${id} unloads live`)
            assert.include(now, 'comments', 'the switch the person turned on stays on')
            assert.include(now, 'threads')
            const kept = decodeTitled(yield* kernel.invokeEncoded('threads.get', { thread: thread.id }).pipe(owner))
            assert.strictEqual(kept.title, 'kept')

            const again = yield* kernel.invoke(sharingStop, {})
            assert.deepStrictEqual([again.files, again.generation], [[], null], 'a solo home writes and reloads nothing')
          }),
        })
        const written = yield* readConfig(path.join(dirs.home, 'config.json'))
        assert.deepStrictEqual(written, { sharing: false, plugins: { builtin: { comments: { enabled: true } } } }, 'what --team wrote is undone, and only that')
      }).pipe(Effect.provide(NodeServices.layer)),
    boots,
  )

  // M61 (D148): Join turns on federation and the team plugin as well as sharing, and records them beside the team profile's
  // set, so the way back turns them off like what the profile turned on, while a switch the person wrote stays theirs.
  it.live(
    'sharing.start with join turns on sharing, federation and the team plugin, recorded as the join’s; sharing.stop turns them off and keeps the person’s own',
    () =>
      Effect.gen(function* () {
        const dirs = yield* scratch
        const path = yield* Path.Path
        const fs = yield* FileSystem.FileSystem
        const installation = path.join(dirs.home, 'config.json')
        yield* session({
          home: dirs.home,
          use: Effect.gen(function* () {
            const kernel = yield* Kernel
            const solo = yield* kernel.invoke(sharingStatus, {})
            assert.deepStrictEqual([solo.mode, solo.profile], ['solo', 'minimal'], 'a home that never set a profile is on minimal')
            yield* kernel.invokeEncoded('plugins.enable', { id: 'comments' }).pipe(owner)

            const started = yield* kernel.invoke(sharingStart, { join: true })
            assert.deepStrictEqual(
              started.files.map(each => each.change),
              [
                'sharing = true',
                'plugins.builtin.federation.enabled = true (for the join)',
                'plugins.builtin.team.enabled = true (for the join)',
                'joined = federation, team',
              ],
            )
            assert.deepStrictEqual(started.joined, ['federation', 'team'])
            assert.includeMembers([...(yield* loaded)], ['federation', 'team', 'members', 'comments'])
            const soloSet = (started.status.sets ?? []).find(each => each.profile === 'solo')
            assert.strictEqual(soloSet?.plugins.find(each => each.id === 'team')?.yours, undefined, 'a join switch is not the person’s own')
            assert.strictEqual(soloSet?.plugins.find(each => each.id === 'comments')?.yours, 'on')

            const again = yield* kernel.invoke(sharingStart, { join: true })
            assert.deepStrictEqual([again.files, again.generation, again.joined], [[], null, []], 'a second join writes and reloads nothing')
          }),
        })
        // M64 (D154): the join's record is the plugin manager's own file, never config.json, which an older binary
        // decodes strictly: rolling the binary back must keep booting on the file a join wrote.
        assert.deepStrictEqual(yield* readConfig(installation), {
          plugins: { builtin: { comments: { enabled: true }, federation: { enabled: true }, team: { enabled: true } } },
          sharing: true,
        })
        assert.deepStrictEqual(yield* readConfig(path.join(dirs.home, 'sharing-joined.json')), { joined: ['federation', 'team'] })
        yield* m60Accepts(installation)

        yield* session({
          home: dirs.home,
          use: Effect.gen(function* () {
            const kernel = yield* Kernel
            const stopped = yield* kernel.invoke(sharingStop, {})
            assert.deepStrictEqual(
              stopped.files.map(each => each.change),
              [
                'sharing = false',
                'plugins.builtin.federation.enabled removed (the join turned it on)',
                'plugins.builtin.team.enabled removed (the join turned it on)',
                'removed: nothing joined is left',
              ],
            )
            assert.deepStrictEqual(stopped.kept, [{ id: 'comments', label: 'comments stays on: you switched it on in config.json' }])
            assert.deepStrictEqual([stopped.status.mode, stopped.status.profile], ['solo', 'minimal'])
            const now = yield* loaded
            for (const id of ['federation', 'team', 'members']) assert.notInclude(now, id, `${id} unloads live`)
            assert.include(now, 'comments', 'the switch the person turned on stays on')
          }),
        })
        assert.deepStrictEqual(yield* readConfig(installation), { plugins: { builtin: { comments: { enabled: true } } }, sharing: false })
        yield* m60Accepts(installation)
        // M67 (VISION §6 item 31): an emptied record is no file at all, so a solo home keeps no trace of the join.
        assert.isFalse(yield* fs.exists(path.join(dirs.home, 'sharing-joined.json')), 'back to solo removes the emptied join record')
      }).pipe(Effect.provide(NodeServices.layer)),
    boots,
  )

  // PR #82 review 2, point 5: no real home ran a build of the M61–M64 window and joined a team, so the migration that
  // moved an M61 `profile.joined` out of config.json is gone with the key; `sharing-joined.json` is the join's record.
  it('profile.joined is no installation key: config.json decodes as an older binary decodes it', () => {
    const written = { sharing: true, profile: { default: 'minimal', joined: ['federation', 'team'] } }
    const decoded = Schema.decodeUnknownExit(InstallationConfigFile)(written, { onExcessProperty: 'error' })
    assert.isTrue(decoded._tag === 'Failure', 'the key the M61 window wrote is not read any more')
  })

  it.live(
    'a boot rewrites nothing in the home: config.json keeps every byte and no join record appears',
    () =>
      Effect.gen(function* () {
        const dirs = yield* scratch
        const path = yield* Path.Path
        const fs = yield* FileSystem.FileSystem
        const installation = path.join(dirs.home, 'config.json')
        const text = '{\n  "sharing": true,\n  "profile": { "default": "team" }\n}\n'
        yield* fs.makeDirectory(dirs.home, { recursive: true })
        yield* fs.writeFileString(installation, text)
        yield* session({ home: dirs.home, use: Effect.void })
        assert.strictEqual(yield* fs.readFileString(installation), text, 'not one byte rewritten')
        assert.isFalse(yield* fs.exists(path.join(dirs.home, 'sharing-joined.json')))
      }).pipe(Effect.provide(NodeServices.layer)),
    boots,
  )

  it.live(
    'a join switch the person later sets with plugins.enable becomes theirs, and the way back keeps it',
    () =>
      Effect.gen(function* () {
        const dirs = yield* scratch
        const path = yield* Path.Path
        const fs = yield* FileSystem.FileSystem
        const installation = path.join(dirs.home, 'config.json')
        yield* session({
          home: dirs.home,
          use: Effect.gen(function* () {
            const kernel = yield* Kernel
            yield* kernel.invoke(sharingStart, { join: true })
            yield* kernel.invokeEncoded('plugins.enable', { id: 'federation' }).pipe(owner)
            const stopped = yield* kernel.invoke(sharingStop, {})
            assert.deepStrictEqual(
              stopped.files.map(each => each.change),
              ['sharing = false', 'plugins.builtin.team.enabled removed (the join turned it on)', 'removed: nothing joined is left'],
            )
            assert.include(yield* loaded, 'federation')
            assert.notInclude(yield* loaded, 'team')
          }),
        })
        assert.deepStrictEqual(yield* readConfig(installation), { sharing: false, plugins: { builtin: { federation: { enabled: true } } } })
        assert.isFalse(
          yield* fs.exists(path.join(dirs.home, 'sharing-joined.json')),
          'the person’s switch left the join’s record, then the way back emptied it',
        )
      }).pipe(Effect.provide(NodeServices.layer)),
    boots,
  )

  // M55: a profile owns its plugin set, declared once (`profileSets` in the runtime), and the status lists it with every
  // switch the person decided themselves, so `notre sharing status` and Settings say what each way changes before it does.
  it.live(
    'sharing.status lists what solo leaves off and what team turns on, with the person’s own switches marked',
    () =>
      Effect.gen(function* () {
        const dirs = yield* scratch
        const fs = yield* FileSystem.FileSystem
        const path = yield* Path.Path
        yield* fs.makeDirectory(dirs.home, { recursive: true })
        yield* fs.writeFileString(path.join(dirs.home, 'config.json'), JSON.stringify({ plugins: { builtin: { presence: { enabled: false } } } }))
        yield* session({
          home: dirs.home,
          use: Effect.gen(function* () {
            const kernel = yield* Kernel
            const status = yield* kernel.invoke(sharingStatus, {})
            const [solo, team] = status.sets ?? []
            assert.strictEqual(solo?.profile, 'solo')
            assert.sameMembers(
              (solo?.plugins ?? []).map(each => each.id),
              ['members', 'invites', 'comments', 'presence', 'multiplayer', 'share-links', 'team'],
            )
            assert.strictEqual(team?.profile, 'team')
            // Sign-in already loads on a solo home (D137), so the team set lists only what it adds to one.
            assert.deepStrictEqual(
              (team?.plugins ?? []).map(each => [each.id, each.yours ?? null]),
              [
                ['members', null],
                ['invites', null],
                ['comments', null],
                ['presence', 'off'],
                ['multiplayer', null],
              ],
            )
            assert.strictEqual(team?.plugins.find(each => each.id === 'presence')?.name, 'Presence')

            // Switching to team never turns on what the person switched off (M44), and the list said so first.
            const started = yield* kernel.invoke(sharingStart, { team: true })
            assert.notInclude([...(started.generation?.added ?? [])], 'presence')
            assert.notInclude(yield* loaded, 'presence')
            assert.include(yield* loaded, 'multiplayer')
          }),
        })
      }).pipe(Effect.provide(NodeServices.layer)),
    boots,
  )

  it.live(
    'sharing.stop is refused while people data or another person’s token is here, naming each, and writes nothing',
    () =>
      Effect.gen(function* () {
        const dirs = yield* scratch
        const fs = yield* FileSystem.FileSystem
        const path = yield* Path.Path
        const installation = path.join(dirs.home, 'config.json')
        const config = JSON.stringify({
          sharing: true,
          server: { tokens: [{ token: 'secret:NOTRE_TEST_TOKEN_BOB', participant: { id: 'bob', kind: 'human' } }] },
        })
        yield* fs.makeDirectory(dirs.home, { recursive: true })
        yield* fs.writeFileString(installation, config)
        yield* session({
          home: dirs.home,
          use: Effect.gen(function* () {
            const kernel = yield* Kernel
            yield* kernel.invokeEncoded('orgs.create', { id: 'acme', name: 'Acme' }).pipe(owner)
            const status = yield* kernel.invoke(sharingStatus, {})
            assert.deepStrictEqual(
              (status.holds ?? []).map(each => [each.kind, each.id, each.label]),
              [
                ['data', 'members_orgs', '1 organization'],
                ['data', 'members_memberships', '1 membership'],
                ['token', 'bob', 'bob signs in with a server token'],
              ],
            )
            const refused = yield* Effect.flip(kernel.invoke(sharingStop, {}))
            assert.strictEqual(refused._tag, 'SharingStopRefused')
            if (refused._tag !== 'SharingStopRefused') return
            assert.strictEqual(refused.message, 'this installation still shares: 1 organization, 1 membership, bob signs in with a server token')
            assert.deepStrictEqual(
              refused.holds.map(each => each.id),
              ['members_orgs', 'members_memberships', 'bob'],
            )
            assert.include(yield* loaded, 'members', 'a refused stop unloads nothing')
          }),
        })
        assert.strictEqual(yield* fs.readFileString(installation), config, 'a refused stop writes nothing')
      }).pipe(Effect.provide(NodeServices.layer)),
    boots,
  )

  it.live(
    'a revoked invitation no longer holds: the refusal’s own advice clears it, and stop then goes back to solo',
    () =>
      Effect.gen(function* () {
        const dirs = yield* scratch
        const fs = yield* FileSystem.FileSystem
        const path = yield* Path.Path
        yield* fs.makeDirectory(dirs.home, { recursive: true })
        yield* fs.writeFileString(path.join(dirs.home, 'config.json'), JSON.stringify({ sharing: true, profile: { default: 'team' } }))
        yield* session({
          home: dirs.home,
          use: Effect.gen(function* () {
            const kernel = yield* Kernel
            const thread = decodeIdentified(yield* kernel.invokeEncoded('threads.create', { title: 'invited' }).pipe(owner))
            const invite = decodeInvited(
              yield* kernel.invokeEncoded('invites.create', { thread: thread.id, target: 'person', name: 'Bob', origin: 'https://notre.example' }).pipe(owner),
            )
            const held = yield* kernel.invoke(sharingStatus, {})
            assert.deepStrictEqual(
              held.holds.map(each => each.label),
              ['1 thread grant', '1 invitation'],
            )
            assert.strictEqual((yield* Effect.flip(kernel.invoke(sharingStop, {})))._tag, 'SharingStopRefused')

            yield* kernel.invokeEncoded('invites.revoke', { id: invite.invite.id, confirm: true }).pipe(owner)
            assert.deepStrictEqual((yield* kernel.invoke(sharingStatus, {})).holds, [], 'the revoked row stays for the audit, but shares nothing')
            const stopped = yield* kernel.invoke(sharingStop, {})
            assert.deepStrictEqual([stopped.status.on, stopped.status.mode], [false, 'solo'])
          }),
        })
      }).pipe(Effect.provide(NodeServices.layer)),
    boots,
  )

  it.live(
    'the owner’s own comments leave the way back open and come back on the next Share; another person’s reply holds',
    () =>
      Effect.gen(function* () {
        const dirs = yield* scratch
        const fs = yield* FileSystem.FileSystem
        const path = yield* Path.Path
        yield* fs.makeDirectory(dirs.home, { recursive: true })
        yield* fs.writeFileString(path.join(dirs.home, 'config.json'), JSON.stringify({ sharing: true, profile: { default: 'team' } }))
        yield* session({
          home: dirs.home,
          use: Effect.gen(function* () {
            const kernel = yield* Kernel
            const thread = decodeIdentified(yield* kernel.invokeEncoded('threads.create', { title: 'noted' }).pipe(owner))
            const message = decodeIdentified(
              yield* kernel.invokeEncoded('messages.send', { thread: thread.id, parts: [{ _tag: 'Text', text: 'Use a queue for the retries.' }] }).pipe(owner),
            )
            const mine = decodeIdentified(
              yield* kernel.invokeEncoded('comments.add', { thread: thread.id, message: message.id, text: 'cap them at three' }).pipe(owner),
            )
            assert.deepStrictEqual((yield* kernel.invoke(sharingStatus, {})).holds, [], 'only the owner commented: nobody is stranded')

            const stopped = yield* kernel.invoke(sharingStop, {})
            assert.deepStrictEqual([stopped.status.on, stopped.status.mode], [false, 'solo'])
            assert.notInclude(yield* loaded, 'comments', 'solo hides comments')

            yield* kernel.invoke(sharingStart, { team: true })
            const listed = decodeListed(yield* kernel.invokeEncoded('comments.list', { thread: thread.id }).pipe(owner))
            assert.deepStrictEqual(
              listed.comments.map(each => each.id),
              [mine.id],
              'never deleted: the next Share shows it again',
            )

            yield* kernel.invokeEncoded('threads.share', { thread: thread.id, with: 'bob' }).pipe(owner)
            yield* kernel
              .invokeEncoded('comments.add', { thread: thread.id, message: message.id, text: 'why three?', replyTo: mine.id })
              .pipe(withInvocation({ participant: { id: 'bob', kind: 'human' }, scope: {}, correlationId: 'sharing-bob' }))
            const held = yield* kernel.invoke(sharingStatus, {})
            assert.include(
              held.holds.map(each => each.label),
              '1 comment by someone else (1 open discussion)',
            )
            const refused = yield* Effect.flip(kernel.invoke(sharingStop, {}))
            assert.strictEqual(refused._tag, 'SharingStopRefused')
            if (refused._tag === 'SharingStopRefused') assert.include(refused.hint, 'Comments other people wrote are never deleted')
          }),
        })
      }).pipe(Effect.provide(NodeServices.layer)),
    boots,
  )

  it.live(
    'an owner’s live setup (people plugins switched on by hand, with data) is recognised Shared from its data and cannot be switched back',
    () =>
      Effect.gen(function* () {
        const dirs = yield* scratch
        const fs = yield* FileSystem.FileSystem
        const path = yield* Path.Path
        const installation = path.join(dirs.home, 'config.json')
        const config = JSON.stringify({
          plugins: { builtin: { presence: { enabled: true }, 'share-links': { enabled: true }, multiplayer: { enabled: true } } },
        })
        yield* fs.makeDirectory(dirs.home, { recursive: true })
        // Before the upgrade the people built-ins were on by default, and the owner made an organization.
        yield* fs.writeFileString(installation, JSON.stringify({ sharing: true }))
        yield* session({
          home: dirs.home,
          use: Effect.asVoid(Effect.flatMap(Kernel, kernel => kernel.invokeEncoded('orgs.create', { id: 'acme', name: 'Acme' }).pipe(owner))),
        })
        yield* fs.writeFileString(installation, config)
        yield* session({
          home: dirs.home,
          use: Effect.gen(function* () {
            const kernel = yield* Kernel
            const status = yield* kernel.invoke(sharingStatus, {})
            // The switches are no reason (PR #82 review 2, point 1): the organization, recognised once, is.
            assert.deepStrictEqual([status.on, status.reason, status.detail, status.mode, status.profile], [true, 'data', 'members_orgs', 'shared', null])
            assert.include(
              (status.holds ?? []).map(each => each.id),
              'members_orgs',
            )
            const refused = yield* Effect.flip(kernel.invoke(sharingStop, {}))
            assert.strictEqual(refused._tag, 'SharingStopRefused')
            assert.includeMembers([...(yield* loaded)], ['presence', 'share-links', 'multiplayer', 'members'])
          }),
        })
        assert.strictEqual(yield* fs.readFileString(installation), config, 'the owner’s file is left exactly as it was')
        assert.deepStrictEqual(yield* readConfig(path.join(dirs.home, 'sharing-recognised.json')), {
          database: 'data/notrecode.sqlite',
          on: true,
          reason: 'data',
          detail: 'members_orgs',
        })
      }).pipe(Effect.provide(NodeServices.layer)),
    boots,
  )

  it.live(
    'an upgraded home whose people plugins were switched on by hand, with no data, still reads Shared, and the way back keeps the switches (finding 1)',
    () =>
      Effect.gen(function* () {
        const dirs = yield* scratch
        const fs = yield* FileSystem.FileSystem
        const path = yield* Path.Path
        const installation = path.join(dirs.home, 'config.json')
        const config = JSON.stringify({
          plugins: { builtin: { presence: { enabled: true }, 'share-links': { enabled: true }, multiplayer: { enabled: true } } },
        })
        yield* fs.makeDirectory(dirs.home, { recursive: true })
        yield* fs.writeFileString(installation, config)
        // An older build ran this home: its database exists, it recorded no answer, and no people table holds a row.
        yield* session({ home: dirs.home, use: Effect.void })
        yield* fs.remove(path.join(dirs.home, 'sharing-recognised.json'))
        yield* session({
          home: dirs.home,
          use: Effect.gen(function* () {
            const kernel = yield* Kernel
            const status = yield* kernel.invoke(sharingStatus, {})
            assert.deepStrictEqual([status.on, status.reason, status.mode], [true, 'plugin', 'shared'])
            assert.strictEqual(status.summary, `Shared: ${status.detail} was switched on when this installation was upgraded`)
            assert.includeMembers([...(yield* loaded)], ['presence', 'share-links', 'multiplayer', 'members', 'invites', 'comments'])
            const stopped = yield* kernel.invoke(sharingStop, {})
            assert.deepStrictEqual(
              stopped.files.map(each => each.change),
              ['sharing = false'],
            )
            assert.sameMembers(
              stopped.kept.map(each => each.id),
              ['presence', 'share-links', 'multiplayer'],
            )
            assert.deepStrictEqual([stopped.status.on, stopped.status.mode], [false, 'solo'])
          }),
        })
      }).pipe(Effect.provide(NodeServices.layer)),
    boots,
  )

  it.live(
    'the team profile picked with `notre profiles use team` (no Share) reads Shared in team mode, and the way back drops it (finding 2)',
    () =>
      Effect.gen(function* () {
        const dirs = yield* scratch
        const fs = yield* FileSystem.FileSystem
        const path = yield* Path.Path
        const installation = path.join(dirs.home, 'config.json')
        yield* fs.makeDirectory(dirs.home, { recursive: true })
        // What `profiles use team` writes, also after an earlier way back left `sharing: false`.
        for (const before of [{ profile: { default: 'team' } }, { sharing: false, profile: { default: 'team' } }]) {
          yield* fs.writeFileString(installation, JSON.stringify(before))
          yield* session({
            home: dirs.home,
            use: Effect.gen(function* () {
              const kernel = yield* Kernel
              const status = yield* kernel.invoke(sharingStatus, {})
              assert.deepStrictEqual([status.on, status.reason, status.detail, status.mode], [true, 'profile', 'team', 'team'], JSON.stringify(before))
              assert.strictEqual(status.summary, 'Shared: the team profile is on for this installation')
              assert.includeMembers([...(yield* loaded)], ['members', 'invites', 'comments', 'presence', 'multiplayer'])
              const stopped = yield* kernel.invoke(sharingStop, {})
              assert.includeMembers(
                stopped.files.map(each => each.change),
                ['profile.default removed'],
              )
              assert.deepStrictEqual([stopped.status.on, stopped.status.mode], [false, 'solo'])
              const now = yield* loaded
              for (const id of ['members', 'invites', 'comments', 'presence', 'multiplayer']) assert.notInclude(now, id, `${id} unloads live`)
            }),
          })
          assert.deepStrictEqual(yield* readConfig(installation), { sharing: false })
        }
      }).pipe(Effect.provide(NodeServices.layer)),
    boots,
  )

  // M55 review: D136 makes a switch the person wrote theirs wherever they wrote it, the project file included (Settings
  // marks it "stays on: you switched it on"), so the way back keeps it and says where, instead of refusing as M42 did.
  it.live(
    'a people switch in the project file is the person’s own: stop goes back to solo, keeps it and says where it is written',
    () =>
      Effect.gen(function* () {
        const dirs = yield* scratch
        const fs = yield* FileSystem.FileSystem
        const path = yield* Path.Path
        yield* fs.makeDirectory(dirs.home, { recursive: true })
        yield* fs.writeFileString(path.join(dirs.home, 'config.json'), JSON.stringify({ sharing: true, trust: { default: 'trusted' } }))
        yield* fs.makeDirectory(path.join(dirs.project, '.notrecode'), { recursive: true })
        const project = JSON.stringify({ plugins: { builtin: { comments: { enabled: true } } } })
        yield* fs.writeFileString(path.join(dirs.project, '.notrecode', 'config.json'), project)
        yield* session({
          home: dirs.home,
          profile: { project: dirs.project },
          use: Effect.gen(function* () {
            const kernel = yield* Kernel
            const before = yield* kernel.invoke(sharingStatus, {})
            assert.deepStrictEqual(before.holds, [], 'the person’s own switch strands nobody')
            const solo = (before.sets ?? []).find(set => set.profile === 'solo')
            assert.strictEqual(solo?.plugins.find(each => each.id === 'comments')?.yours, 'on')

            const stopped = yield* kernel.invoke(sharingStop, {})
            assert.deepStrictEqual(
              stopped.files.map(each => each.change),
              ['sharing = false'],
            )
            assert.deepStrictEqual(stopped.kept, [{ id: 'comments', label: 'comments stays on: you switched it on in the project config' }])
            assert.deepStrictEqual([stopped.status.on, stopped.status.mode], [false, 'solo'])
            const now = yield* loaded
            assert.include(now, 'comments')
            assert.notInclude(now, 'invites')
          }),
        })
        assert.strictEqual(yield* fs.readFileString(path.join(dirs.project, '.notrecode', 'config.json')), project, 'the project file is not stop’s to write')
      }).pipe(Effect.provide(NodeServices.layer)),
    boots,
  )
})
