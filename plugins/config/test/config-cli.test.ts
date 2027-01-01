import * as NodeServices from '@effect/platform-node/NodeServices'
import { assert, describe, it } from '@effect/vitest'
import { presentation } from '@notrecode/cli-plugin/presentation'
import { ConfigExport, DiffGroup, ImportResult } from '@notrecode/config/contracts'
import { editOutcomeLine, restartLine } from '../src/cli/config.ts'
import { type Applied, SetResult } from '../src/contracts.ts'
import { Effect, FileSystem, Path, Schema, type Scope } from 'effect'
import { type CliResult, runCliIn, runMainIn } from '@notrecode/cli-testing'
import { recordOutput } from '@notrecode/cli-testing/recording'
import { scratch } from '@notrecode/cli-testing/scratch'

const live = (name: string, test: () => Effect.Effect<void, unknown, NodeServices.NodeServices | Scope.Scope>, timeout?: number) =>
  it.live(name, () => test().pipe(Effect.scoped, Effect.provide(NodeServices.layer)), timeout)

const decode = <A>(schema: Schema.Codec<A, unknown>, text: string) => Schema.decodeUnknownSync(Schema.fromJsonString(schema))(text)

/** A real `SetResult` decoded through its contract, with the `live` answer a server or a one-shot command gives. */
const setResult = (live: Applied | null) =>
  Schema.decodeUnknownSync(SetResult)({
    key: 'runs.pollIntervalMillis',
    scope: 'installation',
    location: '<home>/config.json',
    previous: null,
    value: 250,
    apply: 'live',
    restartRequired: false,
    effective: {
      key: 'runs.pollIntervalMillis',
      plugin: 'runs',
      value: 250,
      source: 'installation',
      default: 1000,
      hasDefault: true,
      modified: true,
      layers: [],
      apply: 'live',
      scopes: ['installation'],
      secret: false,
      description: '',
      note: null,
    },
    note: null,
    live,
  })

describe('a write says what the process that answered did', () => {
  // Each case is checked against `restartLine`, the real line a command prints; the expected text is what a person reads.
  it('a --remote write the server applied says so, and names nothing about generations or logs', () => {
    const applied = setResult({ generation: 4, pendingRestart: [], failed: null })
    assert.strictEqual(restartLine(applied, true), ' Live now.')
    assert.strictEqual(
      restartLine(setResult(null), true),
      ' Saved on the server. It did not say whether the change is live yet.',
      'a remote answer with no live result says the change is saved, not that it is live',
    )
  })

  it('a write saved but refused by the running runtime keeps its line with the fix', () => {
    const refused = setResult({ generation: null, pendingRestart: [], failed: { message: 'port 7340 is in use', hint: 'Stop the other process.' } })
    assert.strictEqual(restartLine(refused, true), ' Saved, but not applied: port 7340 is in use. Stop the other process.')
    assert.strictEqual(restartLine(refused, false), ' Saved, but not applied: port 7340 is in use. Stop the other process.')
  })

  it('a one-shot write cannot see the running server, so it says it is saved and names the next step', () => {
    assert.strictEqual(restartLine(setResult(null), false), ' Saved. A running `notre serve` picks it up by itself; add --remote to have it confirm.')
  })
})

describe('a config edit says what the process that answered did', () => {
  // `notre config edit` prints `editOutcomeLine` after a written edit; each case is one of the three outcomes.
  const applied = setResult({ generation: 4, pendingRestart: [], failed: null })
  const restartOnly = { ...applied, restartRequired: true }

  it('a --remote edit the server applied says Live now', () => {
    assert.strictEqual(editOutcomeLine(applied, true), 'Live now.')
  })

  it('a --remote edit the server gave no live answer for says it is saved, not live', () => {
    assert.strictEqual(editOutcomeLine(setResult(null), true), 'Saved on the server. It did not say whether the change is live yet.')
  })

  it('a --remote edit with a restart-only setting says it is live and names the next start', () => {
    assert.strictEqual(editOutcomeLine(restartOnly, true), 'Live now; the restart-only settings apply at the next start of `notre serve`.')
  })

  it('a one-shot edit says it is saved, that a running server picks it up, and how to have it confirmed', () => {
    assert.strictEqual(editOutcomeLine(setResult(null), false), 'Saved. A running `notre serve` picks them up by itself; add --remote to have it confirm.')
    assert.strictEqual(
      editOutcomeLine(restartOnly, false),
      'Saved. A running `notre serve` picks up the rest by itself; the restart-only settings at its next start.',
    )
  })
})

describe('notre config', () => {
  live(
    'set, get with provenance, diff, search, export, import preview then apply, and edit: one recorded session',
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem
        const path = yield* Path.Path
        const source = yield* scratch
        const target = yield* scratch
        const transcript: Array<string> = []
        const notre = (dirs: { readonly home: string; readonly project: string }, args: ReadonlyArray<string>, env?: Readonly<Record<string, string>>) =>
          Effect.gen(function* () {
            const result: CliResult = yield* runCliIn({ home: dirs.home, project: dirs.project, args, ...(env === undefined ? {} : { env }) })

            const rendered = result.failure === undefined ? result.output : `${result.output}error: ${result.failure.message}\nhint: ${result.failure.hint}\n`
            transcript.push(`$ notre ${args.map(arg => (arg.includes(' ') || arg.includes('"') ? `'${arg}'` : arg)).join(' ')}\n${rendered}`)
            return result
          })

        const set = yield* notre(source, ['config', 'set', 'server.port', '8080'])
        assert.isTrue(set.success, set.output)
        assert.include(set.stdout, 'server.port = 8080  [installation:')
        assert.include(set.stderr, 'rebinds to it now')
        yield* notre(source, ['config', 'set', 'server.tokens', '[{"token":"secret:CLI_TOKEN","participant":{"id":"me","kind":"human"}}]'])
        // The one-shot command cannot see whether a running `notre serve` applied the edit, so it must not claim it did: a
        // bundled plugin that failed to load left the previous plugin set serving while the message said "applies now".
        const poll = yield* notre(source, ['config', 'set', 'runs.pollIntervalMillis', '250'])
        assert.isTrue(poll.success, poll.output)
        assert.notInclude(poll.stderr, 'Live now')
        assert.include(poll.stderr, 'Saved. A running `notre serve` picks it up by itself; add --remote to have it confirm.')
        yield* notre(source, ['config', 'set', 'plugins.load', 'once', '--scope', 'project'])

        const get = yield* notre(source, ['config', 'get', 'server.port'])
        assert.include(get.stdout, 'source  installation')
        assert.include(get.stdout, 'default 7340')

        const invalid = yield* notre(source, ['config', 'set', 'runs.pollIntervalMillis', '1'])
        assert.isFalse(invalid.success)
        assert.include(invalid.failure?.message, 'between 10 and 3600000')
        const refused = yield* notre(source, ['config', 'set', 'server.port', '1', '--scope', 'project'])
        assert.include(refused.failure?.message, 'cannot be set at the project layer')
        const typo = yield* notre(source, ['config', 'get', 'sever.port'])
        // One key, the nearest: `server.port`, whose last segment is the typo's, then the command that answers with it. A
        // `portals.*` row or a shortlist of near misses is not what "sever.port" meant, so neither reads as a suggestion.
        assert.include(typo.failure?.hint, 'Did you mean server.port? `notre config search server.port`')

        const diff = yield* notre(source, ['config', 'diff'])
        assert.include(diff.stdout, '  server.port = 8080  [installation]  default 7340')
        // The project is not trusted, so its value is listed but does not load: the row keeps the value in effect and the
        // two facts that do not fit beside it hang under it, wrapped, instead of running off the terminal.
        assert.include(diff.stdout, '  plugins.load = watch  [default]\n    default watch\n    project sets once, not loaded until `notre trust`\n')
        const diffJson = yield* runCliIn({ home: source.home, project: source.project, args: ['config', 'diff', '--json'] })
        const groups = decode(Schema.Struct({ groups: Schema.Array(DiffGroup), count: Schema.Int }), diffJson.stdout)
        assert.strictEqual(groups.count, 4)

        const search = yield* notre(source, ['config', 'search', 'poll', '--modified'])
        assert.match(search.stdout, /^runs\.pollIntervalMillis +250 +installation$/mu, 'the hit names the layer that answers')

        const exportFile = path.join(source.root, 'notrecode-config.json')
        const exported = yield* notre(source, ['config', 'export', '--out', exportFile])
        assert.include(exported.stderr, 'secrets are exported as references only: secret:CLI_TOKEN')
        const document = decode(ConfigExport, yield* fs.readFileString(exportFile))
        assert.deepStrictEqual(document.secrets, ['CLI_TOKEN'])
        const share = yield* runCliIn({ home: source.home, project: source.project, args: ['config', 'export', '--share', '--plugin', 'runs'] })
        assert.match(share.stdout.trim(), /^notre1\.[A-Za-z0-9_-]+$/u)

        const preview = yield* notre(target, ['config', 'import', exportFile])
        assert.include(preview.stdout, 'set    server.port = 8080  [installation]')
        assert.include(preview.stderr, 'missing secrets: NOTRECODE_SECRET_CLI_TOKEN')
        assert.isFalse(yield* fs.exists(path.join(target.home, 'config.json')), 'a preview writes nothing')
        const unattended = yield* notre(target, ['config', 'import', exportFile, '--apply'])
        assert.include(unattended.failure?.hint, '--apply --yes')
        const applied = yield* notre(target, ['config', 'import', exportFile, '--apply', '--yes'])
        assert.isTrue(applied.success, applied.output)
        const appliedJson = yield* runCliIn({ home: target.home, project: target.project, args: ['config', 'import', share.stdout.trim(), '--json'] })
        assert.isTrue(decode(ImportResult, appliedJson.stdout).changes.every(change => change.action === 'unchanged'))
        const targetDiff = yield* runCliIn({ home: target.home, project: target.project, args: ['config', 'diff', '--json'] })
        assert.deepStrictEqual(
          decode(Schema.Struct({ groups: Schema.Array(DiffGroup), count: Schema.Int }), targetDiff.stdout).groups.map(group => [
            group.plugin,
            group.settings.map(setting => [setting.key, setting.value, setting.source]),
          ]),
          groups.groups.map(group => [group.plugin, group.settings.map(setting => [setting.key, setting.value, setting.source])]),
          'the imported installation and project match the exported ones',
        )

        // `config edit`: the editor changes the file; the edit is validated, then written. A broken edit writes nothing.
        const edited = yield* notre(target, ['config', 'edit'], { EDITOR: "perl -pi -e 's/8080/9090/'" })
        assert.include(edited.stdout, 'set    server.port = 9090  [installation]  was 8080')
        const broken = yield* notre(target, ['config', 'edit'], { EDITOR: 'perl -pi -e \'s/9090/"nine"/\'' })
        assert.isFalse(broken.success)
        assert.include(broken.failure?.message, '["server"]["port"]')
        // A refused edit leaves nothing behind: its hint names no file, because the temporary copy is already removed.
        assert.notInclude(broken.failure?.hint ?? '', 'kept in')
        assert.notInclude(broken.failure?.hint ?? '', 'notre-config-')
        const after = yield* runCliIn({ home: target.home, project: target.project, args: ['config', 'get', 'server.port', '--json'] })
        assert.include(after.stdout, '"value": 9090')

        yield* recordOutput({
          directory: 'plugins/config/artifacts',
          name: 'config-session',
          command: 'notre config … (one session: two installations, the second imports the first)',
          text: transcript.join('\n'),
          replace: [
            [source.root, '<source>'],
            [target.root, '<target>'],
            [exportFile, '<source>/notrecode-config.json'],
          ],
        })
      }),
    // Each of the ~20 commands boots a runtime (config, trust, SQLite) on a temp home: 14-16 s alone on a fleet host
    // (2026-12-23), over 20 s beside other jobs.
    60_000,
  )

  /**
   * `config diff` covers what this installation registers and what a file or the environment sets. A plugin's own
   * configuration file and the capabilities it was granted are not settings, so its help says where they are read
   * instead of promising a diff a reader would look for them in. Wrapped output, so the assertions ignore the breaks.
   */
  live('config diff help names where installed plugin settings live', () =>
    Effect.gen(function* () {
      const dirs = yield* scratch
      const help = yield* runCliIn({ home: dirs.home, project: dirs.project, args: ['config', 'diff', '--help'] })
      assert.isTrue(help.success, help.output)
      const text = help.stdout.replace(/\s+/gu, ' ')
      assert.include(text, 'registered settings', 'the summary names what is compared')
      assert.include(text, 'notre plugins info <id>', 'and the command that shows an installed plugin’s own config')
      assert.include(text, 'notre plugins permissions <id>', 'and the one that shows its grants')
    }),
  )

  /**
   * The listing is one line per setting at a fixed 80 columns: a heading row, the key, the effective value and the layer
   * the answer comes from, so a project override is told apart from the default it did not replace. A mistyped key names
   * the one key it probably meant and the command that shows it, with nothing left to fill in by hand.
   */
  live(
    'lists settings under headings that fit 80 columns, names the answer source, and points a mistyped key at config search',
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem
        const path = yield* Path.Path
        const dirs = yield* scratch
        // A value the project really applies, so the listing has to say where its answer comes from.
        yield* fs.makeDirectory(path.join(dirs.project, '.notrecode'), { recursive: true })
        yield* fs.writeFileString(
          path.join(dirs.project, '.notrecode', 'config.json'),
          JSON.stringify({ plugins: { builtin: { threads: { config: { autoArchive: false } } } } }),
        )
        const env = { NOTRECODE_TRUST_ALL: '1' }
        const notre = (args: ReadonlyArray<string>) => runCliIn({ home: dirs.home, project: dirs.project, args, env })

        // A value wider than the room its column has: cut for the listing, whole through the one-key read.
        const tokens = '[{"token":"secret:CLI_TOKEN","participant":{"id":"me","kind":"human"}}]'
        const written = yield* notre(['config', 'set', 'server.tokens', tokens])
        assert.isTrue(written.success, written.output)

        const listing = yield* notre(['config', 'get'])
        assert.isTrue(listing.success, listing.output)
        assert.match(listing.stdout, /^ {3}KEY {2,}VALUE {2,}SOURCE$/mu, 'the listing prints one heading row')
        assert.match(listing.stdout, /^ {3}plugins\.load +watch +default$/mu, 'a setting nobody sets names the default')
        assert.match(listing.stdout, /^\* {2}threads\.autoArchive +false +project$/mu, 'a project value names the project as the source')
        assert.match(listing.stdout, /^\* {2}server\.tokens +\S+… {2}installation$/mu, 'a value wider than its column is cut, not wrapped')
        for (const line of listing.stdout.trimEnd().split('\n')) assert.isAtMost(line.length, 80, `a row fits 80 columns: ${line}`)
        // The whole value is one read away, and the machine document keeps every value unformatted.
        assert.include((yield* notre(['config', 'get', 'server.tokens'])).stdout, `server.tokens = ${tokens}`)
        const rows = decode(
          Schema.Struct({ settings: Schema.Array(Schema.Struct({ key: Schema.String, value: Schema.Json, source: Schema.String })) }),
          (yield* notre(['config', 'get', '--json'])).stdout,
        )
        assert.deepStrictEqual(rows.settings.find(setting => setting.key === 'server.tokens')?.value, JSON.parse(tokens))
        assert.strictEqual(rows.settings.find(setting => setting.key === 'threads.autoArchive')?.source, 'project')

        const typo = yield* notre(['config', 'get', 'sever.port'])
        assert.isFalse(typo.success)
        assert.include(typo.failure?.message, 'no setting is named sever.port')
        assert.include(typo.failure?.hint, 'Did you mean server.port?', 'one suggestion, the nearest key')
        assert.include(typo.failure?.hint, 'notre config search server.port', 'and the command that answers with it')
        assert.notInclude(typo.failure?.hint ?? '', '<words>', 'nothing to fill in by hand')
      }),
    // Nine one-shot commands, each booting the runtime on a temp home: 60 s covers a loaded runner.
    60_000,
  )

  /**
   * The three reads a person uses to find and check a setting draw the same columns at 80 cells: a heading row, one row
   * per setting with the key and the source whole, and the prose wrapped under the row it belongs to — nothing a reader
   * has to scroll sideways for, and no pretty-printed JSON where a sentence belongs.
   */
  live(
    'search, schema, one key and the file location fit 80 cells with the prose wrapped under its row',
    () =>
      Effect.gen(function* () {
        const dirs = yield* scratch
        const notre = (args: ReadonlyArray<string>) => runCliIn({ home: dirs.home, project: dirs.project, args })
        const lines = (text: string) => text.trimEnd().split('\n')
        /**
         * No line takes more cells than the 80 a pipe, a CI log and a phone terminal give it. A line the machine writes
         * is exempt: `~/.notrecode/config.json` fits, but the scratch home a test runs in is a `/var/folders/…` path of its
         * own, and cutting a path to fit loses the one thing a reader copies out of it. `table.ts` draws an id column the
         * same way.
         */
        const within = (text: string, command: string, exempt: ReadonlyArray<string> = []) => {
          for (const line of lines(text))
            if (!exempt.some(prefix => line.startsWith(prefix))) assert.isAtMost(presentation.cellWidth(line), 80, `${command} fits 80 cells: ${line}`)
        }

        const search = yield* notre(['config', 'search', 'poll'])
        assert.isTrue(search.success, search.output)
        assert.match(search.stdout, /^KEY +VALUE +SOURCE$/mu, 'the hits print under one heading row')
        assert.match(search.stdout, /^runs\.pollIntervalMillis +\S.* +default$/mu, 'a hit names its key, its value and the layer that answered')
        const hits = lines(search.stdout)
        const poll = hits.findIndex(line => line.startsWith('runs.pollIntervalMillis'))
        assert.isAtLeast(poll, 0)
        assert.match(hits[poll + 1] ?? '', /^ {2}How often `runs\.watch` re-reads the journal/u, 'its description hangs under the row, wrapped')
        assert.include(search.stdout, 'How often `runs.watch` re-reads the journal for events another process wrote.', 'the whole sentence, never cut')
        assert.include(search.stderr, 'settings found')
        within(search.stdout, 'config search')

        const none = yield* notre(['config', 'search', 'zzzunmatched'])
        assert.isTrue(none.success, none.output)
        assert.match(none.stdout, /^no setting matches "?zzzunmatched"?/mu, 'an empty search names what it looked for')
        assert.match(none.stdout, /^next: notre config schema/mu, 'and the one command that lists them')
        assert.notInclude(none.stdout, 'no setting matches; ', 'not the one-line shrug it printed before')

        const schema = yield* notre(['config', 'schema', '--plugin', 'runs'])
        assert.isTrue(schema.success, schema.output)
        assert.match(schema.stdout, /^runs — Runs that survive restarts: a journal, approvals, pinned plans and recovery at startup\.$/mu, 'the plugin heads its own group')
        assert.match(schema.stdout, /^ {2}runs\.enabled +boolean, installation\/project, live/mu, 'one key per line, then what it takes')
        const keys = lines(schema.stdout)
        const enabled = keys.findIndex(line => /^ {2}runs\.enabled /u.test(line))
        assert.isAtLeast(enabled, 0)
        assert.match(keys[enabled + 1] ?? '', /^ {4}\S/u, 'its description hangs under the key, wrapped')
        within(schema.stdout, 'config schema')

        const route = yield* notre(['config', 'schema', '--key', 'agent-loop.modelRoute'])
        assert.include(route.stdout, 'model: string')
        assert.include(route.stdout, 'account: string | null')
        assert.include(
          route.stdout.replace(/\s+/gu, ' '),
          'effort: "off" | "minimal" | "low" | "medium" | "high" | "xhigh" | "max" | "ultra" | "persistent" | null',
        )
        within(route.stdout, 'config schema --key agent-loop.modelRoute')

        const key = yield* notre(['config', 'get', 'server.port'])
        assert.match(key.stdout, /^server\.port = 7340$/mu)
        assert.match(key.stdout, /^ {2}source +default$/mu, 'the block aligns its keys in one column')
        assert.match(key.stdout, /^ {2}applies +live; clients of the old address reconnect; scopes installation$/mu)
        within(key.stdout, 'config get <key>')

        const location = yield* notre(['config', 'location'])
        assert.isTrue(location.success, location.output)
        assert.match(location.stdout, /^scope +installation$/mu, 'the file location is a key/value block')
        assert.match(location.stdout, /^file +\S.*config\.json$/mu, 'with the path whole, not nested in JSON')
        assert.notInclude(location.stdout, '{', 'no pretty-printed document where a person reads where it lives')
        assert.match(location.stdout, /^next: notre config get/mu, 'and the command that lists what it holds')
        within(location.stdout, 'config location', ['file  '])
        const locationJson = yield* runCliIn({ home: dirs.home, project: dirs.project, args: ['config', 'location', '--json'] })
        assert.include(locationJson.stdout, '"document"', '--json still carries the raw document')
      }),
    // Twelve one-shot commands, each booting the runtime on a temp home: 90 s covers a loaded runner.
    90_000,
  )

  live(
    'keeps a digit-only value as text for a string setting, so a Discord id survives unquoted, and still a number for a port',
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem
        const path = yield* Path.Path
        const dirs = yield* scratch
        const id = '123456789012345678'
        const guild = yield* runCliIn({ home: dirs.home, project: dirs.project, args: ['config', 'set', 'chat-bridge.discordGuild', id] })
        assert.isTrue(guild.success, guild.output)
        const port = yield* runCliIn({ home: dirs.home, project: dirs.project, args: ['config', 'set', 'server.port', '9090'] })
        assert.isTrue(port.success, port.output)
        const written = decode(
          Schema.Struct({
            server: Schema.Struct({ port: Schema.Number }),
            plugins: Schema.Struct({ builtin: Schema.Struct({ 'chat-bridge': Schema.Struct({ config: Schema.Struct({ discordGuild: Schema.String }) }) }) }),
          }),
          yield* fs.readFileString(path.join(dirs.home, 'config.json')),
        )
        assert.strictEqual(written.plugins.builtin['chat-bridge'].config.discordGuild, id, 'every digit kept, as a string')
        assert.strictEqual(written.server.port, 9090)
      }),
    // Two one-shot commands, each booting the runtime on a temp home.
    30_000,
  )

  live(
    'config edit reports a write the plugins refuse as invalid and writes nothing',
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem
        const path = yield* Path.Path
        const dirs = yield* scratch
        const script = path.join(dirs.home, 'editor.sh')
        const refused = JSON.stringify({
          server: { host: '0.0.0.0' },
          plugins: { builtin: { federation: { enabled: true } } },
        })
        yield* fs.writeFileString(script, `#!/bin/sh\nprintf '%s' '${refused}' > "$1"\n`)
        const result = yield* runCliIn({
          home: dirs.home,
          project: dirs.project,
          args: ['config', 'edit'],
          env: { EDITOR: `sh ${script}` },
        })
        assert.isFalse(result.success, result.output)
        assert.include(result.failure?.message ?? '', 'invalid:')
        assert.include(result.failure?.message ?? '', 'not changed')
        assert.include(result.failure?.message ?? '', 'nothing was written')
        assert.include(result.failure?.hint ?? '', 'The previous plugins keep serving')
        const file = path.join(dirs.home, 'config.json')
        const saved = (yield* fs.exists(file)) ? yield* fs.readFileString(file) : '{}'
        assert.notInclude(saved, 'federation')
      }),
    30_000,
  )

  live('--json failures are one envelope on stderr with a stable code', () =>
    Effect.gen(function* () {
      const dirs = yield* scratch
      const result = yield* runMainIn({ home: dirs.home, project: dirs.project, args: ['config', 'set', 'server.port', 'eighty', '--json'] })
      assert.strictEqual(result.exitCode, 1)
      assert.strictEqual(result.stdout, '')
      assert.include(result.stderr, '"ok":false')
      assert.include(result.stderr, 'server.port')
    }),
  )
})
