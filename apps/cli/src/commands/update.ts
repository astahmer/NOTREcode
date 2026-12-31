import { presentation, type KeyValue } from '@notrecode/cli-plugin/presentation'
import { Host } from '@notrecode/host'
import { Config, Effect, FileSystem, Option, Path, Ref, Schema } from 'effect'
import { cliErrors } from '../errors.ts'
import { LkgData } from '../lkg/data.ts'
import { compareVersions, detectInstallation, type Installation } from '../lkg/install-kind.ts'
import { capture } from '../lkg/process.ts'
import { runUpdate } from '../lkg/run-update.ts'
import { Checkout } from '../lkg/source.ts'
import { LkgStore, type MigrationRef } from '../lkg/store.ts'
import { ReleaseSwap } from '../lkg/swap.ts'
import { Output, render } from '../output.ts'
import { verifyReleaseSums } from '../release-key.ts'
import { lkg } from './lkg.ts'
import { serveRestart } from './serve-restart.ts'

const Version = /^notre (\S+)/mu

const named = (rows: ReadonlyArray<MigrationRef>) => rows.map(row => `${row.plugin}/${row.id}`)

/**
 * The unit that serves this machine keeps running the build it started with: an update that does not restart it reports
 * success while the old code is still what a client gets (VISION 34). Empty where no unit manages `notre serve` here, and
 * the restart goes through the same child-process service the rest of the command uses, so nothing else is spawnable.
 */
const serviceLines = Effect.gen(function* () {
  const host = yield* Host
  const path = yield* Path.Path
  const environment = yield* host.env
  const userHome = environment.HOME
  if (userHome === undefined || userHome.length === 0) return []
  return yield* serveRestart.afterUpdate({
    platform: host.platform,
    userHome,
    xdgConfigHome: environment.XDG_CONFIG_HOME,
    run: argv => {
      const [program = '', ...args] = argv
      return capture({ command: program, args, cwd: path.resolve('.'), timeout: '2 minutes' }).pipe(
        Effect.map(result => ({ code: result.exitCode, output: `${result.stdout}${result.stderr}` })),
      )
    },
  })
})

/** The Node running this command; a Bun-compiled `notre` runs the candidate bundle with `node` from PATH. */
const nodePath = Effect.map(Effect.service(Host), host => ('Bun' in globalThis ? 'node' : host.execPath))

/**
 * The report's rows, in one block. `column: 10` is the width `migrations` needs, so every answer this command prints —
 * the plan, the preview, the run — lines its values up in the same column instead of each block finding its own. No
 * `width`: a version, a path and a command are printed whole, and the prose rows are short enough for 80 cells.
 */
const block = (rows: ReadonlyArray<KeyValue>) => presentation.keyValues(rows, { column: 10 })

/** Prints one report: `line` for a result, `status` for a preview the promotion that follows then reports on stdout. */
const print = (rows: ReadonlyArray<KeyValue>, sink: (text: string) => Effect.Effect<void>) => Effect.forEach(block(rows), line => sink(line), { discard: true })

/** What this `notre` is and how it is updated. Reads only paths; spawns nothing. */
const installation = Effect.gen(function* () {
  const host = yield* Host
  const path = yield* Path.Path
  const here = yield* path.fromFileUrl(new URL('.', import.meta.url)).pipe(Effect.option)
  // The checkout the running code lives in, not the working directory's: a global install run inside a checkout is still npm.
  const checkout = Option.isSome(here) ? yield* Checkout.find(here) : Option.none<string>()
  const updateCommand = yield* Config.option(Config.String('NOTRE_UPDATE_COMMAND')).pipe(Effect.orElseSucceed(() => Option.none<string>()))

  return detectInstallation({
    script: host.script,
    execPath: host.execPath,
    moduleUrl: import.meta.url,
    checkout: Option.getOrUndefined(checkout),
    updateCommand: Option.getOrUndefined(updateCommand),
  })
})

/**
 * Where the release comes from: the repository's own `cli-v*` releases, unless a fork or a mirror names another origin
 * (`NOTRECODE_RELEASE_API` answers the same JSON as `api.github.com`, `NOTRECODE_RELEASE_REPO` names the workflow whose
 * attestation is verified).
 */
const releaseOrigin = Effect.gen(function* () {
  const apiUrl = yield* Config.option(Config.String('NOTRECODE_RELEASE_API'))
  const repository = yield* Config.option(Config.String('NOTRECODE_RELEASE_REPO'))

  return { apiUrl: Option.getOrUndefined(apiUrl), repository: Option.getOrUndefined(repository) }
})

/** `installed  npm · <evidence> · notre 0.0.1`: the kind, what said so, and the version that is running. */
const installedRow = (install: Installation, version: string): KeyValue => ({
  key: 'installed',
  value: `${install.kind} · ${install.evidence} · notre ${version}`,
})

/** The rows every answer starts with: the status word, the install kind, and one row per command that fetches code. */
const openingRows = (status: string, install: Installation, version: string): ReadonlyArray<KeyValue> => [
  { key: 'status', value: status },
  installedRow(install, version),
  // A route that takes two steps continues under its first line, the way `install-kind.ts` writes it.
  ...install.update.map((line, index) => ({ key: index === 0 ? 'update' : '', value: line })),
]

/** `notre update --run [--yes]`: prints the install kind's update command, and runs it only with `--yes`. */
const runInstallUpdate = Effect.fn('install update run')(function* (options: {
  readonly version: string
  readonly yes: boolean
  readonly source: Option.Option<string>
}) {
  const host = yield* Host
  const out = yield* Output
  const detected = yield* installation
  // A Bun binary has no checkout of its own: `--source` names the one to rebuild it from.
  const install =
    detected.kind === 'bun-binary' && Option.isSome(options.source)
      ? detectInstallation({ script: undefined, execPath: host.execPath, moduleUrl: 'file:///$bunfs/root/notre', checkout: options.source.value })
      : detected
  const path = yield* Path.Path
  const result = yield* runUpdate({ installation: install, yes: options.yes, cwd: path.resolve('.') })
  const report = { installation: install, current: options.version, ...result }
  if (result.command === null)
    return yield* render(
      report,
      print(
        [
          ...openingRows(presentation.statusLabel('idle', { word: 'no update command for this install kind' }), install, options.version),
          { key: 'changed', value: 'nothing · this install kind has no update command to run' },
          {
            key: 'next',
            value:
              install.kind === 'bun-binary'
                ? '`notre update --run --source <checkout>` rebuilds this binary'
                : install.kind === 'source'
                  ? 'update the checkout (the commands above), then `notre update`'
                  : 'reinstall notre with npm, pnpm or nix to get an update command',
          },
        ],
        out.line,
      ),
    )
  if (!result.ran)
    return yield* render(
      report,
      print(
        [
          ...openingRows(presentation.statusLabel('warning', { word: 'not run yet' }), install, options.version),
          { key: 'would run', value: result.command },
          { key: 'changed', value: 'nothing · the update command above ran nowhere' },
          { key: 'next', value: '`notre update --run --yes` runs it' },
        ],
        out.line,
      ),
    )
  if (result.exitCode !== 0)
    return yield* cliErrors.failure(
      `\`${result.command}\` failed (exit ${result.exitCode}): ${result.output.trim().split('\n').slice(-3).join(' · ')}`,
      'Fix what the output names and run `notre update --run --yes` again, or run the command yourself.',
    )
  // New code is installed: the unit that started with the old build must restart, or the machine serves the old one.
  const service = yield* serviceLines
  return yield* render(
    { ...report, service },
    Effect.gen(function* () {
      yield* print(
        [
          ...openingRows(presentation.statusLabel('ok', { word: 'ran' }), install, options.version),
          { key: 'ran', value: result.command },
          { key: 'changed', value: 'the installed code is the new version; this process still runs the old one' },
        ],
        out.line,
      )
      for (const line of service) yield* out.line(line)
      yield* print([{ key: 'next', value: '`notre --version` shows the new version' }], out.line)
    }),
  )
})

/**
 * Runs a built candidate on an empty home to learn its version and the migrations it applies, then compares them with
 * this installation's data: `pending` are applied at its first start, `unknown` are in the data but not in the build
 * (forward-only migrations: the build is older than the data).
 */
const previewCandidate = Effect.fn('preview candidate')(function* (options: {
  readonly dist: string
  readonly node: string
  readonly workdir: string
  readonly home: string
}) {
  const fs = yield* FileSystem.FileSystem
  const path = yield* Path.Path
  const fresh = path.join(options.workdir, 'preview-home')
  yield* fs.makeDirectory(fresh, { recursive: true })
  const env = { NOTRECODE_HOME: fresh, NOTRECODE_PROJECT: options.workdir, NOTRECODE_LKG_ID: '', NOTRECODE_LKG_ROOT: '', NO_COLOR: '1' }
  const entry = path.join(options.dist, 'notre.mjs')
  const booted = yield* capture({ command: options.node, args: [entry, '--version'], cwd: options.workdir, env, timeout: '60 seconds' })
  const candidate = Version.exec(booted.stdout)?.[1]
  if (booted.exitCode !== 0 || candidate === undefined)
    return yield* cliErrors.failure(
      `the new build does not start: ${booted.stderr.trim().split('\n').at(-1) ?? `exit ${booted.exitCode}`}`,
      'Fix the build (`node apps/cli/build.ts` in the checkout) and run `notre update` again; nothing changed.',
      'not_applied',
    )
  const opened = yield* capture({ command: options.node, args: [entry, 'plugins', 'list', '--json'], cwd: options.workdir, env, timeout: '60 seconds' })
  const known = opened.exitCode === 0 ? yield* LkgData.readMigrations(path.join(fresh, 'data', 'notrecode.sqlite')) : []
  const database = yield* LkgData.liveDatabase(options.home)
  const data = yield* LkgData.readMigrations(database)

  const applied = new Set(named(data))
  return {
    version: candidate,
    database,
    pending: known.filter(row => !applied.has(`${row.plugin}/${row.id}`)),
    unknown: LkgData.migrationsNewerThan({ data, known }),
  }
})

/**
 * What a candidate means, never how it looks: the version it carries against the running one, and whether the data
 * already knows migrations it does not — the two reasons a promotion is refused.
 */
const verdictOf = (options: { readonly running: string; readonly candidate: string; readonly unknown: ReadonlyArray<MigrationRef> }) => {
  const older = compareVersions(options.candidate, options.running) < 0
  const downgrade = older || options.unknown.length > 0
  const status = downgrade
    ? presentation.statusLabel('warning', { word: 'not promotable' })
    : compareVersions(options.candidate, options.running) > 0
      ? presentation.statusLabel('info', { word: 'update available' })
      : presentation.statusLabel('ok', { word: 'up to date' })
  return { older, downgrade, status }
}

const Mode = Schema.Literals(['check', 'apply'])

/**
 * `notre update [--check]`. Names the install kind and the command that fetches new code. With a checkout (or `--from`
 * a built dist) it builds the candidate, previews the migrations it will apply, refuses a downgrade (an older version, or
 * data it does not know), and promotes it through the LKG gate; `--check` stops after the preview and changes nothing.
 */
const update = (options: {
  /** The running CLI's version (`notre --version`). */
  readonly version: string
  readonly mode: typeof Mode.Type
  readonly from: Option.Option<string>
  readonly source: Option.Option<string>
  readonly binaries: boolean
  /** `--run`: the install kind's update command instead of a build; executed only with `yes`. */
  readonly run?: boolean
  readonly yes?: boolean
  /** `--rollback`: put back the binary the last release upgrade replaced. */
  readonly rollback?: boolean
  /** `--allow-unsigned`: install a release whose `SHA256SUMS` no key signed. Explicit, and off by default. */
  readonly allowUnsigned?: boolean
}) =>
  Effect.gen(function* () {
    if (options.rollback === true) {
      const out = yield* Output
      const paths = yield* LkgStore.paths()
      const report = yield* ReleaseSwap.rollback({ store: paths.root })
      return yield* render(
        report,
        Effect.gen(function* () {
          yield* out.line(`rolled back ${report.target} to notre ${report.version}`)
          yield* out.line(`kept        notre ${report.previous?.version ?? 'unknown'} as ${report.target}.previous`)
          yield* out.line('next       `notre --version` shows the restored version; `notre update --rollback` again returns to the newer one')
        }),
      )
    }
    if (options.run === true) return yield* runInstallUpdate({ version: options.version, yes: options.yes === true, source: options.source })
    const fs = yield* FileSystem.FileSystem
    const path = yield* Path.Path
    const out = yield* Output
    const install = yield* installation
    const paths = yield* LkgStore.paths()
    const version = options.version
    const checkout = Option.isSome(options.source)
      ? yield* Checkout.find(options.source)
      : install.kind === 'source'
        ? Option.some(install.evidence)
        : Option.none<string>()
    // A released binary is the one install kind that replaces itself: the newest cli-v* release, verified and swapped in.
    // `--source`, `--from` and `--run` keep their own paths (a rebuild, a dist you already have, the kind's command).
    if (Option.isNone(options.from) && Option.isNone(options.source) && install.kind === 'bun-binary') {
      const host = yield* Host
      const release = yield* releaseOrigin
      // What could be proven about the checksum's signature, for the report below: the swap calls this before it trusts a
      // hash the file lists, and a refusal there stops the upgrade with the bytes untouched.
      const signature = yield* Ref.make<'verified' | 'unsigned' | 'unchecked'>('unchecked')
      const report = yield* ReleaseSwap.swap({
        target: host.execPath,
        store: paths.root,
        platform: host.platform,
        arch: host.arch,
        apiUrl: release.apiUrl,
        repository: release.repository,
        current: version,
        verifySums: input =>
          Effect.flatMap(verifyReleaseSums({ ...input, allowUnsigned: options.allowUnsigned === true }), verdict => Ref.set(signature, verdict)),
        apply: options.mode === 'apply',
      })
      const checked = yield* Ref.get(signature)
      const provenance =
        report.attestation === 'verified'
          ? 'gh attestation verified'
          : report.attestation === 'unavailable'
            ? 'provenance unchecked: `gh` is not on PATH'
            : 'provenance unchecked: a mirror origin has no attestation to check'
      // The running version is the newest release, or ahead of it: nothing is installed, so nothing restarts.
      if (report.action === 'current')
        return yield* render(
          report,
          print(
            [
              ...openingRows(presentation.statusLabel('ok', { word: 'up to date' }), install, version),
              { key: 'release', value: `already on notre ${report.version} · no newer cli-v* release publishes ${report.asset}` },
              { key: 'changed', value: 'nothing · the newest release is not newer than this binary' },
              {
                key: 'next',
                value: '`notre update --check` reports again after a release is published; `notre update --rollback` restores the previous binary',
              },
            ],
            out.line,
          ),
        )
      // New bytes at the target: the unit that started with the old build must restart, or it serves the old code.
      const service = report.applied ? yield* serviceLines : []
      return yield* render(
        { ...report, service },
        Effect.gen(function* () {
          yield* print(
            [
              ...openingRows(
                report.applied ? presentation.statusLabel('ok', { word: 'installed' }) : presentation.statusLabel('info', { word: 'update available' }),
                install,
                version,
              ),
              {
                key: 'release',
                value: `${report.action === 'check' ? 'would install' : 'installed'} notre ${report.version} · ${report.asset} · sha256 ${report.digest.slice(0, 12)}…`,
              },
              {
                key: 'verified',
                value: `SHA256SUMS · ${checked === 'verified' ? 'signed by the NOTREcode release key' : checked === 'unsigned' ? 'unsigned, installed because --allow-unsigned' : 'signature unchecked'} · ${provenance}`,
              },
              ...(report.applied && report.previous !== null
                ? [{ key: 'swapped', value: `${report.target} · notre ${report.previous.version} kept as ${report.target}.previous` }]
                : []),
            ],
            out.line,
          )
          for (const line of service) yield* out.line(line)
          yield* print(
            [
              {
                key: 'next',
                value: report.applied
                  ? `\`notre --version\` shows notre ${report.version}; \`notre update --rollback\` restores ${report.previous === null ? 'nothing (no previous binary)' : `notre ${report.previous.version}`}`
                  : '`notre update` installs it',
              },
            ],
            out.line,
          )
        }),
      )
    }
    if (Option.isNone(options.from) && Option.isNone(checkout))
      return yield* render(
        { installation: install, current: version, candidate: null, applied: false },
        print(
          [
            ...openingRows(presentation.statusLabel('idle', { word: 'nothing previewed' }), install, version),
            { key: 'changed', value: 'nothing · this installation holds no build to preview' },
            { key: 'next', value: '`notre update --from <dist>` previews and promotes a build you already have' },
          ],
          out.line,
        ),
      )

    yield* fs.makeDirectory(paths.staging, { recursive: true })
    const workdir = yield* fs.makeTempDirectoryScoped({ directory: paths.staging, prefix: 'upgrade-' })
    const node = yield* nodePath
    const dist = Option.isSome(options.from) ? path.resolve(options.from.value) : path.join(workdir, 'dist')
    if (Option.isNone(options.from) && Option.isSome(checkout)) {
      yield* out.status(`building ${checkout.value} …`)
      // A check only needs the bundle; the binaries come with the build that is promoted.
      const built = yield* Checkout.build({ checkout: checkout.value, node, dist, binaries: options.mode === 'apply' && options.binaries })
      if (built.exitCode !== 0 || !(yield* fs.exists(path.join(dist, 'notre.mjs'))))
        return yield* cliErrors.failure(
          `the build failed (exit ${built.exitCode}): ${built.stderr.trim().split('\n').slice(-3).join(' · ')}`,
          `Fix it and run \`node apps/cli/build.ts\` in ${checkout.value} until it passes, then \`notre update\` again.`,
        )
    }
    const preview = yield* previewCandidate({ dist, node, workdir, home: paths.home })
    const verdict = verdictOf({ running: version, candidate: preview.version, unknown: preview.unknown })
    const report = {
      installation: install,
      current: version,
      candidate: { version: preview.version, dist, pending: preview.pending, unknown: preview.unknown },
      downgrade: verdict.downgrade,
      applied: false,
    }
    const previewRows: ReadonlyArray<KeyValue> = [
      ...openingRows(verdict.status, install, version),
      { key: 'candidate', value: `notre ${preview.version} · ${dist}` },
      {
        key: 'migrations',
        value:
          preview.pending.length === 0
            ? `none pending for ${preview.database}`
            : `${preview.pending.length} pending (each applied when its plugin first runs): ${named(preview.pending).join(', ')}`,
      },
      ...(verdict.downgrade
        ? [
            {
              key: 'downgrade',
              value: verdict.older
                ? `notre ${preview.version} is older than the running ${version}`
                : `the data has migrations this build does not know: ${named(preview.unknown).join(', ')}`,
            },
          ]
        : []),
    ]
    if (options.mode === 'check')
      return yield* render(
        report,
        print(
          [
            ...previewRows,
            { key: 'changed', value: 'nothing · --check stops after the preview' },
            { key: 'next', value: verdict.downgrade ? '`notre update` would refuse it' : '`notre update` gates and promotes it' },
          ],
          out.line,
        ),
      )
    // The preview goes to stderr: stdout is the promotion's result (JSON with --json).
    yield* print(previewRows, out.status)
    if (verdict.downgrade) {
      return yield* cliErrors.failure(
        verdict.older
          ? `refusing a downgrade to notre ${preview.version} (running ${version})`
          : `refusing a build older than the data: ${named(preview.unknown).join(', ')}`,
        'Migrations are forward-only. Build a newer revision; to go back on purpose, `notre lkg rollback <id> --force` points the launcher at a stored build.',
        'not_applied',
      )
    }
    return yield* lkg.promote({ from: Option.some(dist), source: checkout, binaries: options.binaries, tests: [] })
  }).pipe(Effect.scoped)

export const updateCommand = { update, installation }
