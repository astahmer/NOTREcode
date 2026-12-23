import * as NodeServices from '@effect/platform-node/NodeServices'
import { assert, describe, expect, it } from '@effect/vitest'
import { Effect, FileSystem, Path, Schema } from 'effect'
import { notrecodeVersion } from '@notrecode/runtime-contracts/build-stamp'
import { compareVersions, detectInstallation, type Installation } from '../src/lkg/install-kind.ts'
import { presentation } from '../../../packages/cli-plugin/src/presentation.ts'
import { runUpdate } from '../src/lkg/run-update.ts'
import { runCliIn } from '@notrecode/cli-testing'
import { scratch } from '@notrecode/cli-testing/scratch'

const checkout = '/work/notrecode'

describe('notre upgrade: install kind', () => {
  it.each([
    {
      name: 'a source checkout',
      facts: {
        script: `${checkout}/apps/cli/src/main.ts`,
        execPath: '/usr/bin/node',
        moduleUrl: `file://${checkout}/apps/cli/src/commands/upgrade.ts`,
        checkout,
      },
      kind: 'source',
      builds: true,
    },
    {
      name: 'the bundle built in a checkout',
      facts: {
        script: `${checkout}/apps/cli/dist/notre.mjs`,
        execPath: '/usr/bin/node',
        moduleUrl: `file://${checkout}/apps/cli/dist/chunks/upgrade.mjs`,
        checkout,
      },
      kind: 'source',
      builds: true,
    },
    {
      name: 'a global npm install, even when run inside a checkout',
      facts: {
        script: '/usr/lib/node_modules/@notrecode/cli/dist/notre.mjs',
        execPath: '/usr/bin/node',
        moduleUrl: 'file:///usr/lib/node_modules/@notrecode/cli/dist/chunks/upgrade.mjs',
        checkout: undefined,
      },
      kind: 'npm',
      builds: false,
    },
    {
      name: 'a global npm install run by a node from the nix store',
      facts: {
        script: '/home/me/.npm-global/lib/node_modules/@notrecode/cli/dist/notre.mjs',
        execPath: '/nix/store/def-nodejs-24/bin/node',
        moduleUrl: 'file:///home/me/.npm-global/lib/node_modules/@notrecode/cli/dist/chunks/upgrade.mjs',
        checkout: undefined,
      },
      kind: 'npm',
      builds: false,
    },
    {
      name: 'a nix-packaged compiled binary',
      facts: { script: undefined, execPath: '/nix/store/abc-notrecode-0.1.0/bin/notre', moduleUrl: 'file:///$bunfs/root/notre', checkout: undefined },
      kind: 'nix',
      builds: false,
    },
    {
      name: 'a Bun-compiled binary',
      facts: { script: undefined, execPath: '/home/me/.local/bin/notre', moduleUrl: 'file:///$bunfs/root/notre', checkout: undefined },
      kind: 'bun-binary',
      builds: false,
    },
    {
      name: 'a nix package',
      facts: {
        script: '/nix/store/abc-notrecode-0.1.0/lib/notre.mjs',
        execPath: '/nix/store/def-nodejs-24/bin/node',
        moduleUrl: 'file:///nix/store/abc-notrecode-0.1.0/lib/chunks/upgrade.mjs',
        checkout: undefined,
      },
      kind: 'nix',
      builds: false,
    },
  ] as const)('recognizes $name', ({ facts, kind, builds }) => {
    const installation = detectInstallation(facts)
    expect(installation.kind).toBe(kind)
    expect(installation.builds).toBe(builds)
    expect(installation.update.length).toBeGreaterThan(0)
  })

  it('pnpm global installs get the pnpm command', () => {
    const installation = detectInstallation({
      script: '/home/me/.local/share/pnpm/global/5/node_modules/@notrecode/cli/dist/notre.mjs',
      execPath: '/usr/bin/node',
      moduleUrl: 'file:///home/me/.local/share/pnpm/global/5/node_modules/@notrecode/cli/dist/notre.mjs',
      checkout: undefined,
    })
    expect(installation.update).toEqual(['pnpm add --global @notrecode/cli@latest'])
  })

  it('orders versions numerically and ignores pre-release suffixes', () => {
    expect(compareVersions('0.0.2', '0.0.1')).toBe(1)
    expect(compareVersions('0.10.0', '0.9.9')).toBe(1)
    expect(compareVersions('1.0.0', '1.0')).toBe(0)
    expect(compareVersions('0.0.1-abc', '0.0.1')).toBe(0)
    expect(compareVersions('0.0.1', '0.1.0')).toBe(-1)
  })
})

describe('notre upgrade --run', () => {
  it('names one runnable command per kind; a checkout and an unknown install have none', () => {
    const npm = detectInstallation({
      script: '/usr/lib/node_modules/@notrecode/cli/dist/notre.mjs',
      execPath: '/usr/bin/node',
      moduleUrl: 'file:///usr/lib/node_modules/@notrecode/cli/dist/chunks/upgrade.mjs',
      checkout: undefined,
    })
    expect(npm.run).toEqual(['npm', 'install', '--global', '@notrecode/cli@latest'])
    const pnpm = detectInstallation({
      script: '/home/me/.local/share/pnpm/global/5/node_modules/@notrecode/cli/dist/notre.mjs',
      execPath: '/usr/bin/node',
      moduleUrl: 'file:///home/me/.local/share/pnpm/global/5/node_modules/@notrecode/cli/dist/notre.mjs',
      checkout: undefined,
    })
    expect(pnpm.run).toEqual(['pnpm', 'add', '--global', '@notrecode/cli@latest'])
    const nix = detectInstallation({ script: '/nix/store/abc-notrecode/lib/notre.mjs', execPath: '/usr/bin/node', moduleUrl: 'file:///x', checkout: undefined })
    expect(nix.run).toEqual(['nix', 'profile', 'upgrade', '--regex', '.*notrecode.*'])
    const binary = detectInstallation({ script: undefined, execPath: '/bin/notre', moduleUrl: 'file:///$bunfs/root/notre', checkout: undefined })
    expect(binary.run).toBeNull()
    const rebuilt = detectInstallation({ script: undefined, execPath: '/bin/notre', moduleUrl: 'file:///$bunfs/root/notre', checkout })
    expect(rebuilt.run?.slice(-2)).toEqual([checkout, '/bin/notre'])
    expect(detectInstallation({ script: `${checkout}/apps/cli/src/main.ts`, execPath: '/usr/bin/node', moduleUrl: 'file:///x', checkout }).run).toBeNull()
  })

  it("runs the launcher's declared update command for a checkout, and only a bare command name", () => {
    // A Nix-built launcher (nixfiles devClis) runs a dedicated checkout and exports `NOTRE_UPDATE_COMMAND=notre-update`.
    const launched = detectInstallation({
      script: `${checkout}/apps/cli/src/main.ts`,
      execPath: '/usr/bin/node',
      moduleUrl: 'file:///x',
      checkout,
      updateCommand: 'notre-update',
    })
    expect(launched.kind).toBe('source')
    expect(launched.run).toEqual(['notre-update'])
    expect(launched.update[0]).toContain('notre-update')
    expect(launched.update[0]).toContain('NOTRE_UPDATE_COMMAND')
    // `notre upgrade` builds from the evidence of a source install: it must stay the checkout path.
    expect(launched.evidence).toBe(checkout)
    // Anything but a bare name is never run: no path, no argument, no shell.
    for (const updateCommand of ['rm -rf ~', '/tmp/evil', '../notre-update', 'notre-update;id', ''])
      expect(
        detectInstallation({ script: `${checkout}/apps/cli/src/main.ts`, execPath: '/usr/bin/node', moduleUrl: 'file:///x', checkout, updateCommand }).run,
      ).toBeNull()
  })

  it.effect('prints the command without --yes and runs it with --yes', () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem
      const path = yield* Path.Path
      const dir = yield* fs.makeTempDirectoryScoped({ prefix: 'notrecode-upgrade-run-' })
      const marker = path.join(dir, 'updated')
      const installation: Installation = { kind: 'npm', evidence: 'test', update: [], builds: false, run: ['/usr/bin/touch', marker] }
      const printed = yield* runUpdate({ installation, yes: false, cwd: dir })
      assert.deepStrictEqual(printed, { command: `/usr/bin/touch ${marker}`, ran: false, exitCode: null, output: '' })
      assert.isFalse(yield* fs.exists(marker), 'nothing runs before the confirm')
      const ran = yield* runUpdate({ installation, yes: true, cwd: dir })
      assert.deepInclude(ran, { ran: true, exitCode: 0 })
      assert.isTrue(yield* fs.exists(marker))
      const failing = yield* runUpdate({ installation: { ...installation, run: ['/bin/sh', '-c', 'echo nope >&2; exit 3'] }, yes: true, cwd: dir })
      assert.deepInclude(failing, { ran: true, exitCode: 3, output: 'nope\n' })
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  )
})

/** `notre upgrade --run`'s report: what the kind's update command is, and whether it ran. */
const RunReport = Schema.fromJsonString(Schema.Struct({ command: Schema.NullOr(Schema.String), ran: Schema.Boolean, exitCode: Schema.NullOr(Schema.Number) }))

const CheckReport = Schema.fromJsonString(
  Schema.Struct({
    candidate: Schema.Struct({ version: Schema.String, pending: Schema.Array(Schema.Unknown) }),
    downgrade: Schema.Boolean,
    applied: Schema.Boolean,
  }),
)

/**
 * A `dist` a preview can read without a build: it answers `--version` and `plugins list --json` (an empty plugin list,
 * so no migration is pending) and nothing else. `node:*` is never imported: it only prints.
 */
const fixtureDist = (options: { readonly into: string; readonly version: string }) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem
    const path = yield* Path.Path
    yield* fs.makeDirectory(options.into, { recursive: true })
    yield* fs.writeFileString(
      path.join(options.into, 'notre.mjs'),
      ['const args = process.argv.slice(2)', `console.log(args.includes('--version') ? 'notre ${options.version}' : '[]')`, ''].join('\n'),
    )
  })

/**
 * The three outcomes a person must be able to tell apart without reading the code: a preview that changed nothing, a
 * promotion the CLI refuses before it touches the store, and an update command that is printed but never run.
 */
describe('notre upgrade: plan, preview and refusal', () => {
  it.effect('--check previews without promoting, --from refuses a downgrade before the gate, and --run prints a command it did not run', () =>
    Effect.scoped(
      Effect.gen(function* () {
        const dirs = yield* scratch
        const fs = yield* FileSystem.FileSystem
        const path = yield* Path.Path
        const dist = path.join(dirs.root, 'dist')
        // Older than any released version, so the preview has a downgrade to report (and the promotion to refuse).
        yield* fixtureDist({ into: dist, version: '0.0.1' })
        const run = (...args: ReadonlyArray<string>) =>
          runCliIn({ home: dirs.home, project: dirs.project, args, env: { NOTRECODE_LKG_ROOT: '', NOTRECODE_LKG_ID: '' } })
        const promoted = () => fs.exists(path.join(dirs.home, 'lkg', 'current'))

        // 1. A preview: the candidate and its migrations, then plainly that nothing changed.
        const check = yield* run('upgrade', '--check', '--from', dist)
        assert.isTrue(check.success, `${check.output}${check.failure?.message ?? ''}`)
        assert.include(check.stdout, 'candidate  notre 0.0.1')
        assert.include(check.stdout, 'changed    nothing · --check stops after the preview')
        assert.include(check.stdout, 'next       `notre upgrade` would refuse it', 'the preview names what promoting would do')
        assert.isFalse(yield* promoted(), 'a check promotes nothing')
        const previewed = yield* Schema.decodeUnknownEffect(CheckReport)((yield* run('upgrade', '--check', '--from', dist, '--json')).stdout)
        assert.deepInclude(previewed, { downgrade: true, applied: false })
        assert.strictEqual(previewed.candidate.version, '0.0.1')

        // 2. The promotion refuses the same build, before the gate: not_applied, and the store did not move.
        const refused = yield* run('upgrade', '--from', dist)
        assert.isFalse(refused.success)
        assert.strictEqual(refused.failure?.code, 'not_applied')
        assert.strictEqual(refused.failure?.message, `refusing a downgrade to notre 0.0.1 (running ${notrecodeVersion})`)
        assert.include(refused.failure?.hint ?? '', 'notre lkg rollback')
        assert.notInclude(refused.stderr, 'gating', 'the gate never sees a build the CLI already refuses')
        assert.isFalse(yield* promoted(), 'a refusal promotes nothing')

        // 3. `--run` without `--yes` stays print-only: the command is named, and the report says it did not run.
        const sealed = yield* run('upgrade', '--run', '--json')
        assert.isTrue(sealed.success, sealed.output)
        const report = yield* Schema.decodeUnknownEffect(RunReport)(sealed.stdout)
        assert.isFalse(report.ran, 'nothing runs before the confirm')
        assert.isNull(report.exitCode)
        const printed = yield* run('upgrade', '--run')
        assert.isTrue(printed.success, printed.output)
        // The install kind is this test process's: a git or jj checkout that holds the test runner is `source`, which has
        // no update command (fetching rewrites the user's history), while a runner outside the checkout reads as npm.
        // Either way the receipt says nothing changed; with a command, it is the one printed above and never run.
        assert.include(
          printed.stdout,
          report.command === null
            ? 'changed    nothing · this install kind has no update command to run'
            : `would run  ${report.command}\nchanged    nothing · the update command above ran nowhere`,
        )
        assert.notInclude(printed.stdout, 'ran        ', 'no receipt for a command that ran nowhere')
        assert.isFalse(yield* promoted())
      }),
    ).pipe(Effect.provide(NodeServices.layer)),
  )
})

/** Every line a person reads, as the terminal counts it: a CJK or emoji grapheme takes two cells, not one char. */
const tooWide = (stdout: string, except: RegExp) =>
  stdout
    .trimEnd()
    .split('\n')
    .filter(line => !except.test(line))
    .filter(line => presentation.cellWidth(line) > 80)

/**
 * The check's verdict, in the one vocabulary every command speaks: a status word that says what the answer means, the
 * install kind and version in a key/value block, and a value column that lines up across the blocks. `--json` carries
 * the encoded report only — no word that goes stale and no glyph.
 */
describe('notre upgrade: the verdict a person reads', () => {
  it.effect('says up to date or update available, then the one command that changes it', () =>
    Effect.scoped(
      Effect.gen(function* () {
        const dirs = yield* scratch
        const path = yield* Path.Path
        const run = (...args: ReadonlyArray<string>) =>
          runCliIn({ home: dirs.home, project: dirs.project, args, env: { NOTRECODE_LKG_ROOT: '', NOTRECODE_LKG_ID: '' } })
        const running = (yield* run('--version')).stdout.trim().replace('notre ', '')
        const same = path.join(dirs.root, 'same')
        yield* fixtureDist({ into: same, version: running })

        // The candidate is this build: nothing to fetch, and the report says which build that is before it says so.
        const upToDate = yield* run('upgrade', '--check', '--from', same)
        assert.isTrue(upToDate.success, `${upToDate.output}${upToDate.failure?.message ?? ''}`)
        assert.match(upToDate.stdout, /^status {5}✓ up to date$/mu)
        assert.match(upToDate.stdout, /^installed {2}\S+ · \S+ · notre \d+\.\d+\.\d+$/mu, upToDate.stdout)
        assert.include(upToDate.stdout, 'next       `notre upgrade` gates and promotes it')
        // A version, an id, a path and a command are printed whole; only the prose rows are short enough to promise 80
        // cells. A checkout's update route (`jj git fetch && jj rebase …`) is wider than 80 once its key is in front of it.
        assert.deepStrictEqual(tooWide(upToDate.stdout, /^(installed|update|candidate|migrations) +|^ {11}\S/u), [])

        const newer = path.join(dirs.root, 'newer')
        yield* fixtureDist({ into: newer, version: '99.0.0' })
        const available = yield* run('upgrade', '--check', '--from', newer)
        assert.isTrue(available.success, available.output)
        assert.match(available.stdout, /^status {5}› update available$/mu)

        // `--json` is the report, not the block: the words above never leak into what a script reads.
        const json = yield* run('upgrade', '--check', '--from', newer, '--json')
        assert.notInclude(json.stdout, 'update available')
        assert.notInclude(json.stdout, '›')

        // Every block of this command lines its values up in one column, whichever branch answered: `status` starts it,
        // and `installed`, `changed` and `next` are the same width apart whether the kind has a command or not.
        const printed = yield* run('upgrade', '--run')
        assert.isTrue(printed.success, printed.output)
        assert.match(printed.stdout, /^status {5}\S/mu)
        assert.match(printed.stdout, /^installed {2}\S/mu)
        assert.match(printed.stdout, /^changed {4}\S/mu)
        assert.match(printed.stdout, /^next {7}\S/mu)
        // A kind that has an update command names it two cells after its key, and says it did not run.
        if (printed.stdout.includes('would run')) {
          assert.match(printed.stdout, /^would run {2}\S/mu)
          assert.match(printed.stdout, /^status {5}! not run yet$/mu)
        }
        assert.deepStrictEqual(tooWide(printed.stdout, /^(installed|update|would run) {2,}|^ {11}\S/u), [])
      }),
    ).pipe(Effect.provide(NodeServices.layer)),
  )
})

/**
 * The command a person is told to run, per install kind (plans/17 row T10): `notre upgrade` prints these lines as its
 * `update` rows and `--run` executes the matching argv, so the kind's own command is the whole answer a kind that cannot
 * replace itself gives. A wrong kind here prints a command that would reinstall the wrong thing.
 */
describe('notre upgrade: the command it prints for each install kind', () => {
  const cases: ReadonlyArray<{
    readonly name: string
    readonly facts: Parameters<typeof detectInstallation>[0]
    readonly update: ReadonlyArray<string>
    readonly run: ReadonlyArray<string> | null
  }> = [
    {
      name: 'an npm global install prints npm’s global add',
      facts: {
        script: '/usr/lib/node_modules/@notrecode/cli/dist/notre.mjs',
        execPath: '/usr/bin/node',
        moduleUrl: 'file:///usr/lib/node_modules/@notrecode/cli/dist/chunks/upgrade.mjs',
        checkout: undefined,
      },
      update: ['npm install --global @notrecode/cli@latest'],
      run: ['npm', 'install', '--global', '@notrecode/cli@latest'],
    },
    {
      name: 'a pnpm global install prints pnpm’s global add',
      facts: {
        script: '/Users/bea/Library/pnpm/global/5/node_modules/@notrecode/cli/dist/notre.mjs',
        execPath: '/Users/bea/.local/share/fnm/node-versions/v24/installation/bin/node',
        moduleUrl: 'file:///Users/bea/Library/pnpm/global/5/node_modules/@notrecode/cli/dist/chunks/upgrade.mjs',
        checkout: undefined,
      },
      update: ['pnpm add --global @notrecode/cli@latest'],
      run: ['pnpm', 'add', '--global', '@notrecode/cli@latest'],
    },
    {
      name: 'a nix install names the flake update and the profile upgrade, and never runs either',
      facts: {
        script: '/nix/store/aaaa/bin/notre',
        execPath: '/nix/store/bbbb/bin/node',
        moduleUrl: 'file:///nix/store/aaaa/lib/notre.mjs',
        checkout: undefined,
      },
      update: [
        'nix flake update notrecode   # in the flake that pins notrecode, then re-apply it (nixapply, home-manager switch, …)',
        "nix profile upgrade --regex '.*notrecode.*'   # for a profile install",
      ],
      run: ['nix', 'profile', 'upgrade', '--regex', '.*notrecode.*'],
    },
    {
      name: 'a Bun binary is rebuilt in a checkout and copied over itself',
      facts: { script: undefined, execPath: '/usr/local/bin/notre', moduleUrl: 'file:///$bunfs/root/notre.mjs', checkout: undefined },
      update: [
        'node apps/cli/build.ts   # in a NOTREcode checkout; then notre upgrade --from <checkout>/apps/cli/dist',
        'cp <checkout>/apps/cli/dist/notre-bun-bytecode /usr/local/bin/notre',
      ],
      run: null,
    },
  ]

  it.each(cases)('$name', ({ facts, update, run }) => {
    const installation = detectInstallation(facts)
    assert.deepStrictEqual(installation.update, update)
    assert.deepStrictEqual(installation.run, run)
    assert.isFalse(installation.builds)
  })
})
