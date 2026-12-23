import * as NodeServices from '@effect/platform-node/NodeServices'
import { assert, describe, it } from '@effect/vitest'
import { cliBundle } from '@notrecode/cli-testing/served'
import { runChild } from '@notrecode/kernel-test/child'
import { Effect, FileSystem, Path, Schema } from 'effect'

/** One row of `plugins list --json`, as much of it as this test reads. */
const PluginRow = Schema.Struct({ id: Schema.String, kind: Schema.String, status: Schema.String })

/** A run of the built CLI: what it wrote on both streams and how it exited. */
interface Ran {
  readonly args: string
  readonly stdout: string
  readonly stderr: string
  readonly exitCode: number
}

/**
 * A warning a person would see: the level the runtime prints above the default log level. The optional tools a chat
 * does not need (a sleep inhibitor, git, jj) must never reach this stream.
 */
const shownWarning = /^(warning|error): /mu

describe('a minimal install: the bundle in an empty directory with no tools', () => {
  it.live(
    'help, doctor and an offline hello answer with exit 0 and no warning, with and without every optional plugin',
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem
        const path = yield* Path.Path
        const scratch = yield* fs.makeTempDirectoryScoped({ prefix: 'notrecode-minimal-' })
        const dist = yield* cliBundle

        // A home of its own, and a directory that is no repository: no jj and no git may be needed to answer a turn.
        const home = path.join(scratch, 'home')
        const work = path.join(scratch, 'work')
        const bin = path.join(scratch, 'bin')
        yield* fs.makeDirectory(home)
        yield* fs.makeDirectory(work)
        yield* fs.makeDirectory(bin)
        // The only program on PATH, and the only one a chat needs: no git, no jj, no shell tool that could stand in.
        yield* fs.symlink(process.execPath, path.join(bin, 'node'))
        // Every variable that would point a driver at the host's own logins, so the turn cannot borrow the machine's.
        const homes = {
          HOME: home,
          XDG_CONFIG_HOME: path.join(home, '.config'),
          XDG_DATA_HOME: path.join(home, '.local', 'share'),
          CLAUDE_CONFIG_DIR: path.join(home, '.claude'),
          CODEX_HOME: path.join(home, '.codex'),
        }
        const base = {
          ...homes,
          PATH: bin,
          NOTRECODE_HOME: home,
          // No shared server: a one-shot command boots its own runtime and exits.
          NOTRECODE_SHARED_SERVER: 'off',
          // The test-only offline demo answers the one chat below without an account or a network.
          NOTRECODE_OFFLINE_MODEL: '1',
        }
        const notre = (args: ReadonlyArray<string>, extra: Record<string, string> = {}) =>
          Effect.map(
            runChild({ command: process.execPath, args: [path.join(dist, 'notre.mjs'), ...args], cwd: work, env: { ...base, ...extra } }),
            (ran): Ran => ({ args: args.join(' '), stdout: ran.stdout, stderr: ran.stderr, exitCode: Number(ran.exitCode) }),
          )

        /** The commands a person runs first, and the simplest chat there is. */
        const answers = (ran: Ran) => {
          assert.strictEqual(ran.exitCode, 0, `notre ${ran.args} exited ${ran.exitCode}: ${ran.stderr}`)
          assert.notMatch(ran.stderr, shownWarning, `notre ${ran.args} warned about a tool this machine lacks`)
          return ran
        }

        // The PATH really is hermetic: node answers and the two version controls do not, so nothing below can reach them.
        const probe = (command: string) =>
          Effect.result(runChild({ command, args: ['--version'], cwd: work, env: base })).pipe(
            Effect.map(outcome => (outcome._tag === 'Success' ? outcome.success.exitCode : undefined)),
          )
        assert.strictEqual(yield* probe('node'), 0, 'the bundle runs on the only program this PATH has')
        assert.strictEqual(yield* probe('git'), undefined, 'git is not on PATH')
        assert.strictEqual(yield* probe('jj'), undefined, 'jj is not on PATH')

        const help = answers(yield* notre(['--help']))
        assert.include(help.stdout, 'doctor')
        const doctor = answers(yield* notre(['doctor']))
        assert.match(doctor.stdout, /^✓ \d+ checks? ok · --json has the detail$/mu)
        const hello = answers(yield* notre(['-p', 'hello', '--model', 'offline/default']))
        assert.include(hello.stdout, 'offline fallback')

        // Every plugin the installation lists as optional (off by default) goes off again by name, in one profile.
        const listed = yield* notre(['plugins', 'list', '--json'])
        const rows = yield* Schema.decodeUnknownEffect(Schema.fromJsonString(Schema.Array(PluginRow)))(listed.stdout)
        const optional = rows.filter(row => row.kind === 'builtin' && row.status === 'disabled').map(row => row.id)
        assert.isAbove(optional.length, 0, 'the installation lists no optional builtin; pick another way to find them')
        const profiles = path.join(home, 'profiles')
        yield* fs.makeDirectory(profiles)
        yield* fs.writeFileString(
          path.join(profiles, 'optional-off.json'),
          `${JSON.stringify(
            {
              format: 'notrecode.profile',
              version: 1,
              name: 'optional-off',
              description: 'What this test turns on: nothing optional.',
              config: { plugins: { builtin: Object.fromEntries(optional.map(id => [id, { enabled: false }])) } },
            },
            null,
            2,
          )}\n`,
        )
        const profile = ['--profile', 'optional-off']
        answers(yield* notre([...profile, '--help']))
        answers(yield* notre([...profile, 'doctor']))
        answers(yield* notre([...profile, '-p', 'hello', '--model', 'offline/default']))

        // The profile really applied: each optional builtin answers `disabled` under it, and none of them came back.
        const profiled = yield* notre([...profile, 'plugins', 'list', '--json'])
        const under = yield* Schema.decodeUnknownEffect(Schema.fromJsonString(Schema.Array(PluginRow)))(profiled.stdout)
        assert.deepStrictEqual(
          optional.filter(id => under.find(row => row.id === id)?.status !== 'disabled'),
          [],
          'the profile left an optional plugin on',
        )
      }).pipe(Effect.provide(NodeServices.layer)),
    // Bundles every plugin with rolldown, then runs the bundle six times.
    180_000,
  )
})
