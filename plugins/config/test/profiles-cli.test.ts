import * as NodeServices from '@effect/platform-node/NodeServices'
import { assert, describe, it } from '@effect/vitest'
import { presentation } from '@notrecode/cli-plugin/presentation'
import { UserProfileFile } from '@notrecode/runtime'
import { Effect, FileSystem, Path, Schema, type Scope } from 'effect'
import { type CliResult, runCliIn } from '@notrecode/cli-testing'
import { recordOutput } from '@notrecode/cli-testing/recording'
import { scratch } from '@notrecode/cli-testing/scratch'

const live = (name: string, test: () => Effect.Effect<void, unknown, NodeServices.NodeServices | Scope.Scope>, timeout?: number) =>
  it.live(name, () => test().pipe(Effect.scoped, Effect.provide(NodeServices.layer)), timeout)

const Share = Schema.Struct({ share: Schema.String })
const ImportPreview = Schema.Struct({
  applied: Schema.Boolean,
  unknownBuiltins: Schema.Array(Schema.String),
  diff: Schema.Array(Schema.Struct({ key: Schema.String })),
})
const decode = <A>(schema: Schema.Codec<A, unknown>, text: string) => Schema.decodeUnknownSync(Schema.fromJsonString(schema))(text)

describe('notre profiles', () => {
  // A dozen one-shot commands, each booting the runtime: longer than the 2 s default on a loaded machine.
  live(
    'list, show, a committed profile, --profile per invocation, a collaborator, use, diff, export/import, remove: one recorded session',
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem
        const path = yield* Path.Path
        const dirs = yield* scratch
        // A profile a collaborator commits next to the built-ins: `full`, plus auto-workspace and a stricter approval
        // mode. Accounts stay in the personal home profile, never in a repository.
        const mineText = `${JSON.stringify(
          {
            format: 'notrecode.profile',
            version: 1,
            name: 'mine',
            description: 'A committed profile: full, plus auto-workspace and auto-edit approvals.',
            extends: 'full',
            config: { plugins: { builtin: { workspace: { config: { autoWorkspace: true } } } }, approvals: { mode: 'auto-edit' } },
          },
          null,
          2,
        )}\n`
        // The committed profile is a valid profile document (unknown keys refused, as boot decodes it).
        const mine = Schema.decodeUnknownSync(Schema.fromJsonString(UserProfileFile))(mineText, { onExcessProperty: 'error' })
        assert.strictEqual(mine.name, 'mine')
        // A profile committed in a repository is shared: accounts live in the personal home profile.
        assert.isUndefined(mine.accounts)
        yield* fs.makeDirectory(path.join(dirs.project, '.notrecode', 'profiles'), { recursive: true })
        yield* fs.writeFileString(path.join(dirs.project, '.notrecode', 'profiles', 'mine.json'), mineText)

        const transcript: Array<string> = []
        const env = { NOTRECODE_TRUST_ALL: '1' }
        const notre = (args: ReadonlyArray<string>) =>
          Effect.gen(function* () {
            const result: CliResult = yield* runCliIn({ home: dirs.home, project: dirs.project, args, env })

            const rendered = result.failure === undefined ? result.output : `${result.output}error: ${result.failure.message}\nhint: ${result.failure.hint}\n`
            transcript.push(`$ notre ${args.map(arg => (arg.includes(' ') ? `'${arg}'` : arg)).join(' ')}\n${rendered}`)
            return result
          })

        const list = yield* notre(['profiles', 'list'])
        assert.isTrue(list.success, list.output)
        assert.include(list.stdout, 'active: minimal (the defaults)')
        assert.match(list.stdout, /^ {2}mine +project +/mu)
        assert.match(list.stdout, /^ {2}full +builtin +\+\d+ plugins$/mu)

        const show = yield* notre(['profiles', 'show', 'mine'])
        assert.isTrue(show.success, show.output)
        assert.include(show.stdout, 'extends full')
        assert.include(show.stdout, 'approvals.mode = "auto-edit"  [was "ask" · default]')
        assert.include(show.stdout, 'workspace.autoWorkspace = true')

        // The mine profile validates against every built-in's config Schema of the CLI (workspace included).
        const exported = yield* runCliIn({ home: dirs.home, project: dirs.project, args: ['profiles', 'export', 'mine', '--json'], env })
        assert.isTrue(exported.success, exported.output)
        const share = decode(Share, exported.stdout).share
        const preview = yield* runCliIn({
          home: dirs.home,
          project: dirs.project,
          args: ['profiles', 'import', share, '--name', 'mine-copy', '--place', 'home', '--json'],
          env,
        })
        assert.isTrue(preview.success, preview.output)
        const previewed = decode(ImportPreview, preview.stdout)
        assert.isFalse(previewed.applied)
        assert.deepStrictEqual(previewed.unknownBuiltins, [])
        assert.isAbove(previewed.diff.length, 5)
        const shown = yield* notre(['profiles', 'import', share, '--name', 'mine-copy', '--place', 'home'])
        assert.include(shown.stdout, 'preview mine-copy')
        const saved = yield* notre(['profiles', 'import', share, '--name', 'mine-copy', '--place', 'home', '--apply', '--confirm'])
        assert.include(saved.stdout, 'saved mine-copy')
        const copy = yield* notre(['profiles', 'diff', 'mine-copy', '--against', 'mine'])
        assert.include(copy.stdout, 'mine-copy vs mine: 0 difference(s)')

        const approvals = yield* notre(['--profile', 'mine', 'config', 'get', 'approvals.mode'])
        assert.include(approvals.stdout, 'approvals.mode = auto-edit')
        assert.include(approvals.stdout, 'source  profile')
        const defaults = yield* notre(['config', 'get', 'approvals.mode'])
        assert.include(defaults.stdout, 'source  default')

        // A collaborator adds theirs next to it; selecting bob never brings mine's switches.
        const bob = yield* notre(['profiles', 'create', 'bob', '--enable', 'prompt-stash', '--description', 'Bob'])
        assert.isTrue(bob.success, bob.output)
        assert.include(bob.stdout, 'created bob at')
        const asBob = yield* notre(['--profile', 'bob', 'config', 'get', 'backlog.enabled'])
        assert.include(asBob.stdout, 'source  default')
        const asMine = yield* notre(['--profile', 'mine', 'config', 'get', 'backlog.enabled'])
        assert.include(asMine.stdout, 'source  profile')

        // A composed profile from both: `--use` names each entry, a bracketed one takes only that part.
        const composed = yield* notre(['profiles', 'create', 'composed', '--use', 'full', '--use', 'mine[plugins]', '--place', 'home'])
        assert.isTrue(composed.success, composed.output)
        const composition = yield* notre(['profiles', 'show', 'composed'])
        assert.isTrue(composition.success, composition.output)
        // One row per document that applied, with the parts it gave: `mine` only contributed its plugin switches.
        assert.include(composition.stdout, 'via mine[plugins]')
        assert.include(composition.stdout, 'plugins,approvals,accounts')
        const composedList = yield* notre(['profiles', 'list'])
        assert.include(composedList.stdout, 'full + mine[plugins]')
        // An unknown part or a missing document is refused before anything is written, with the fix in the hint.
        const unknownPart = yield* notre(['profiles', 'create', 'bad-part', '--use', 'full[nope]'])
        assert.isFalse(unknownPart.success)
        assert.include(unknownPart.failure?.hint, 'plugins, approvals, accounts')
        const missing = yield* notre(['profiles', 'create', 'no-parent', '--use', 'ghost'])
        assert.isFalse(missing.success)
        assert.include(missing.failure?.message, 'ghost')
        // A refused create writes nothing: the next one with the same name is not told it already exists.
        const retried = yield* notre(['profiles', 'create', 'bad-part', '--use', 'full'])
        assert.isTrue(retried.success, retried.output)

        const used = yield* notre(['profiles', 'use', 'mine'])
        assert.include(used.stdout, 'profile.default = mine')
        const afterUse = yield* notre(['profiles', 'list'])
        assert.include(afterUse.stdout, 'active: mine (installation, project)')
        const diff = yield* notre(['profiles', 'diff', 'mine', '--against', 'full'])
        assert.include(diff.stdout, 'mine vs full')
        assert.include(diff.stdout, 'approvals.mode')

        // The everyday spelling: `notre profile list` names the active profile and where every row comes from, and
        // `notre profile use` writes the same installation default `notre profiles use` does.
        const aliased = yield* notre(['profile', 'list'])
        assert.include(aliased.stdout, 'active: mine (installation, project)')
        assert.match(aliased.stdout, /^✓ mine +project +/mu)
        assert.match(aliased.stdout, /^ {2}full +builtin +/mu)
        const aliasedUse = yield* notre(['profile', 'use', 'bob'])
        assert.include(aliasedUse.stdout, 'profile.default = bob')
        const backToMine = yield* notre(['profile', 'use', 'mine'])
        assert.include(backToMine.stdout, 'profile.default = mine (was bob)')

        const typo = yield* notre(['--profile', 'nope', 'profiles', 'list'])
        assert.isFalse(typo.success)
        assert.include(typo.failure?.message, 'no profile is named nope')

        const removed = yield* notre(['profiles', 'remove', 'bob', '--yes'])
        assert.isTrue(removed.success, removed.output)
        const back = yield* notre(['profiles', 'use', '--clear'])
        assert.include(back.stdout, 'profile.default = (defaults)')

        yield* recordOutput({
          directory: 'plugins/config/artifacts',
          name: 'profiles-session',
          command: 'pnpm exec vitest run plugins/config/test/profiles-cli.test.ts  # NOTRECODE_SCREENSHOTS=1 refreshes this file',
          text: transcript.join('\n'),
          replace: [
            [share, 'notreprofile1.<share>'],
            [dirs.home, '<home>'],
            [dirs.project, '<project>'],
          ],
        })
      }),
    120_000,
  )

  /**
   * One row per profile under one heading row: the name, where the document comes from and what it adds, the profile this
   * installation applies marked `✓`, and the layer underneath said once. Cells, not tabs, and a row never wider than the
   * 80 cells a pipe, a CI log and a phone terminal give it.
   */
  live(
    'list draws PROFILE, SOURCE and ADDS under one heading, marks the active row, and fits 80 cells',
    () =>
      Effect.gen(function* () {
        const dirs = yield* scratch
        const env = { NOTRECODE_TRUST_ALL: '1' }
        const notre = (args: ReadonlyArray<string>) => runCliIn({ home: dirs.home, project: dirs.project, args, env })
        const within = (text: string) => {
          for (const line of text.trimEnd().split('\n')) assert.isAtMost(presentation.cellWidth(line), 80, `a row fits 80 cells: ${line}`)
        }

        const list = yield* notre(['profiles', 'list'])
        assert.isTrue(list.success, list.output)
        assert.match(list.stdout, /^PROFILE +SOURCE +ADDS$/mu, 'the profiles print under one heading row')
        assert.match(list.stdout, /^ {2}full +builtin +\+\d+ plugins$/mu, 'a built-in says where it comes from and what it adds')
        assert.match(list.stdout, /^ {2}minimal +builtin +no plugin switches$/mu, 'the one that switches nothing on says so')
        assert.include(list.stdout, 'active: minimal (the defaults)')
        assert.match(list.stdout, /^base: standard — the built-ins every profile and the project set over$/mu)
        assert.notInclude(list.stdout, '\t', 'columns, never tabs')
        within(list.stdout)

        const used = yield* notre(['profiles', 'use', 'full'])
        assert.isTrue(used.success, used.output)
        const after = yield* notre(['profiles', 'list'])
        assert.match(after.stdout, /^✓ full +builtin +\+\d+ plugins$/mu, 'the profile in effect carries the marker')
        assert.match(after.stdout, /^ {2}minimal +builtin +no plugin switches$/mu, 'and the others do not')
        assert.match(after.stdout, /^active: full \(installation, builtin\)$/mu, 'with how it was chosen')
        within(after.stdout)

        // `--json` is the contract every other channel reads: the marker and the heading are presentation only.
        const json = decode(
          Schema.Struct({
            active: Schema.NullOr(Schema.Struct({ name: Schema.String })),
            profiles: Schema.Array(Schema.Struct({ name: Schema.String, source: Schema.String, active: Schema.Boolean, enables: Schema.Array(Schema.String) })),
          }),
          (yield* runCliIn({ home: dirs.home, project: dirs.project, args: ['profiles', 'list', '--json'], env })).stdout,
        )
        assert.strictEqual(json.active?.name, 'full')
        assert.deepStrictEqual(
          json.profiles.map(row => [row.name, row.source, row.active]),
          [
            ['full', 'builtin', true],
            ['minimal', 'builtin', false],
            ['team', 'builtin', false],
          ],
          'the names, sources and the marker as data',
        )
      }),
    // Five one-shot commands, each booting the runtime on a temp home: 60 s covers a loaded runner.
    60_000,
  )

  live(
    'a safe boot ignores the profile and project config and prints how to leave it',
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem
        const path = yield* Path.Path
        const dirs = yield* scratch
        yield* fs.makeDirectory(path.join(dirs.project, '.notrecode', 'profiles'), { recursive: true })
        yield* fs.writeFileString(
          path.join(dirs.project, '.notrecode', 'config.json'),
          JSON.stringify({ profile: { default: 'mine' }, plugins: { builtin: { backlog: { enabled: true } } } }),
        )
        yield* fs.writeFileString(
          path.join(dirs.project, '.notrecode', 'profiles', 'mine.json'),
          JSON.stringify({
            format: 'notrecode.profile',
            version: 1,
            name: 'mine',
            config: { plugins: { builtin: { budgets: { enabled: true } } } },
          }),
        )
        const transcript: Array<string> = []
        const env = { NOTRECODE_TRUST_ALL: '1' }
        const notre = (args: ReadonlyArray<string>, extra: Readonly<Record<string, string>> = {}) =>
          Effect.gen(function* () {
            const result = yield* runCliIn({ home: dirs.home, project: dirs.project, args, env: { ...env, ...extra } })

            const prefix = Object.entries(extra)
              .map(([key, value]) => `${key}=${value} `)
              .join('')
            const rendered = result.failure === undefined ? result.output : `${result.output}error: ${result.failure.message}\nhint: ${result.failure.hint}\n`
            transcript.push(`$ ${prefix}notre ${args.join(' ')}\n${rendered.trimEnd()}`)
            return result
          })

        // Without safe mode the project config and its suggested profile apply.
        const normal = yield* notre(['config', 'get', 'backlog.enabled'])
        assert.isTrue(normal.success, normal.output)
        assert.include(normal.stdout, 'source  project')

        // A broken project config (an unknown approval mode) fails the normal boot; safe mode never reads it.
        yield* fs.writeFileString(
          path.join(dirs.project, '.notrecode', 'config.json'),
          JSON.stringify({ profile: { default: 'mine' }, approvals: { mode: 'nope' } }),
        )
        const broken = yield* notre(['config', 'get', 'backlog.enabled'])
        assert.isFalse(broken.success)

        const safe = yield* notre(['--safe', 'config', 'get', 'backlog.enabled'])
        assert.isTrue(safe.success, safe.output)
        assert.include(safe.stdout, 'source  default')
        assert.include(safe.stderr, 'safe mode: core plugins only')
        assert.include(safe.stderr, 'Drop --safe or unset NOTRECODE_SAFE')

        // The environment variable is the same boot.
        const fromEnv = yield* notre(['config', 'get', 'backlog.enabled'], { NOTRECODE_SAFE: '1' })
        assert.isTrue(fromEnv.success, fromEnv.output)
        assert.include(fromEnv.stdout, 'source  default')
        assert.include(fromEnv.stderr, 'safe mode: core plugins only')

        // A global flag: it may sit after the command too (`notre serve --safe`).
        const afterCommand = yield* notre(['config', 'get', 'backlog.enabled', '--safe'])
        assert.isTrue(afterCommand.success, afterCommand.output)
        assert.include(afterCommand.stdout, 'source  default')
        assert.include(afterCommand.stderr, 'safe mode: core plugins only')

        yield* recordOutput({
          directory: 'apps/cli/artifacts',
          name: 'safe-mode',
          command: 'pnpm exec vitest run plugins/config/test/profiles-cli.test.ts  # NOTRECODE_SCREENSHOTS=1 refreshes this file',
          text: transcript.join('\n'),
          replace: [
            [dirs.home, '<home>'],
            [dirs.project, '<project>'],
          ],
        })
      }),
    60_000,
  )
})
