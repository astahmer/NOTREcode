import { presentation, type KeyValue } from '@notrecode/cli-plugin/presentation'
import { Host } from '@notrecode/host'
import { Clock, Config, Effect, FileSystem, Option, Path } from 'effect'
import * as Digest from 'effect/crypto/Digest'
import { cliErrors } from '../errors.ts'
import { LkgData } from '../lkg/data.ts'
import { type GateResult, runGate } from '../lkg/gate.ts'
import { shimScript } from '../lkg/shim.ts'
import { Checkout } from '../lkg/source.ts'
import { type LkgManifest, type LkgPaths, LkgStore } from '../lkg/store.ts'
import { Output, render } from '../output.ts'
import { TextKit } from '@notrecode/runtime-contracts/text'

const short = (value: string | null) => (value === null ? '—' : value.slice(0, 12))

const nowIso = Effect.map(Clock.currentTimeMillis, millis => new Date(millis).toISOString())

const sourceLine = (manifest: LkgManifest) =>
  manifest.source === null
    ? 'unknown (promoted with --from)'
    : `${manifest.source.vcs ?? 'no vcs'} ${short(manifest.source.changeId ?? manifest.source.commitId)}${manifest.source.changeId === null ? '' : ` (${short(manifest.source.commitId)})`} · ${manifest.source.directory}`

const checksLine = (checks: LkgManifest['checks']) =>
  checks.map(check => `${check.name}${check.runtime === 'bun' ? '(bun)' : ''} ${check.ok ? '✓' : '✗'}`).join('  ')

/**
 * How long ago a build was promoted, in the one vocabulary every command ages a stamp with (`3d ago`, `Nov 22`). The JSON
 * keeps the absolute timestamp; this is display only, so `--json` never carries a phrase that goes stale.
 */
const ageOf = (promotedAt: string, now: number) => TextKit.age({ now, at: Date.parse(promotedAt), style: 'detail' })

/** The status block's rows, lined up in one column and wrapped at the 80 cells a pipe and a CI log are readable at. */
const block = (rows: ReadonlyArray<KeyValue>) => presentation.keyValues(rows, { column: 10, width: 80 })

/** The Node running this command, recorded so the launcher needs nothing from PATH; a Bun-compiled `notre` has none. */
const nodePath = Effect.map(Effect.service(Host), host => ('Bun' in globalThis ? 'node' : host.execPath))

/** Live data versus a stored build: the migrations the build would not know. */
const dataCheck = Effect.fn('data check')(function* (options: { readonly paths: LkgPaths; readonly manifest: LkgManifest }) {
  const database = yield* LkgData.liveDatabase(options.paths.home)
  const data = yield* LkgData.readMigrations(database)

  return { database, migrations: data.length, newer: LkgData.migrationsNewerThan({ data, known: options.manifest.migrations }) }
})

const currentManifest = Effect.fn('current manifest')(function* (paths: LkgPaths) {
  const current = yield* LkgStore.readCurrent(paths)

  return Option.isSome(current) ? yield* LkgStore.readManifest({ paths, id: current.value }) : Option.none<LkgManifest>()
})

const status = Effect.fn('cli status')(function* () {
  const fs = yield* FileSystem.FileSystem
  const out = yield* Output
  const paths = yield* LkgStore.paths()
  const settings = yield* LkgStore.readSettings(paths)
  const versions = yield* LkgStore.listVersions(paths)
  const manifest = yield* currentManifest(paths)
  const data = Option.isSome(manifest) ? Option.some(yield* dataCheck({ paths, manifest: manifest.value })) : Option.none()
  const installed = yield* fs.exists(paths.shim)
  const report = {
    root: paths.root,
    current: Option.getOrNull(manifest),
    data: Option.getOrNull(data),
    settings,
    shim: { path: paths.shim, installed },
    versions: versions.map(version => version.id),
  }
  yield* render(
    report,
    Effect.gen(function* () {
      const now = yield* Clock.currentTimeMillis
      const print = (rows: ReadonlyArray<KeyValue>) => Effect.forEach(block(rows), text => out.line(text), { discard: true })
      // A store nobody has pinned says what is missing and the one command that fills it, like any other empty result.
      if (Option.isNone(manifest))
        yield* Effect.forEach(
          presentation.emptyState({ subject: 'no build is pinned', next: { command: 'notre lkg promote', why: 'builds this checkout and gates it first' } }),
          text => out.line(text),
          { discard: true },
        )
      else {
        const value = manifest.value
        // One command, with its target: the newest other stored build, not "work out which id to pass".
        const other = versions.find(version => version.id !== value.id)
        yield* print([
          { key: 'current', value: `${value.id} · notre ${value.version} · promoted ${ageOf(value.promotedAt, now)}` },
          { key: 'source', value: sourceLine(value) },
          { key: 'checks', value: checksLine(value.checks) },
          ...(other === undefined
            ? []
            : [{ key: 'rollback', value: `notre lkg rollback ${other.id}   # notre ${other.version}, promoted ${ageOf(other.promotedAt, now)}` }]),
        ])
      }
      const newer = Option.isSome(data) ? data.value.newer : []
      yield* print([
        ...(Option.isSome(data)
          ? [
              {
                key: 'data',
                value:
                  newer.length === 0
                    ? presentation.statusLabel('ok', { word: `compatible (${data.value.migrations} migrations in ${data.value.database})` })
                    : presentation.statusLabel('error', { word: `NEWER than this build: ${newer.map(row => `${row.plugin}/${row.id}`).join(', ')}` }),
              },
              ...(newer.length === 0 ? [] : [{ key: 'next', value: 'notre lkg promote   # pins a build that knows these migrations' }]),
            ]
          : []),
        {
          key: 'launcher',
          value: installed
            ? `${presentation.statusLabel('ok', { word: 'installed' })} · ${paths.shim} · autoFallback ${settings.autoFallback ? 'on' : 'off'}`
            : `${presentation.statusLabel('warning', { word: 'not installed' })} · \`notre lkg install-shim\` · autoFallback ${settings.autoFallback ? 'on' : 'off'}`,
        },
        { key: 'store', value: `${paths.root} · ${TextKit.plural({ count: versions.length, one: 'version' })} (keep ${settings.keep})` },
      ])
    }),
  )
})

const list = Effect.fn('cli list')(function* () {
  const out = yield* Output
  const paths = yield* LkgStore.paths()
  const versions = yield* LkgStore.listVersions(paths)
  const current = Option.getOrNull(yield* LkgStore.readCurrent(paths))
  yield* render(
    versions.map(version => ({ ...version, current: version.id === current })),
    Effect.gen(function* () {
      const now = yield* Clock.currentTimeMillis
      if (versions.length === 0)
        return yield* Effect.forEach(
          presentation.emptyState({ subject: 'no stored builds', next: { command: 'notre lkg promote', why: 'builds this checkout and gates it first' } }),
          text => out.line(text),
          { discard: true },
        )
      // `*` marks the build the launcher runs, the age is relative, and the source stays whole on its own line.
      yield* Effect.forEach(
        versions,
        version =>
          Effect.gen(function* () {
            yield* out.line(`${version.id === current ? '*' : ' '} ${version.id}`)
            const rows: ReadonlyArray<KeyValue> = [
              { key: 'notre', value: `${version.version} · promoted ${ageOf(version.promotedAt, now)} · ${sourceLine(version)}` },
            ]
            yield* Effect.forEach(presentation.keyValues(rows, { indent: '  ', column: 3, width: 80 }), text => out.line(text), { discard: true })
          }),
        { discard: true },
      )
    }),
  )
})

const refusal = (options: { readonly gate: GateResult; readonly hash: string; readonly log: string; readonly current: Option.Option<string> }) => {
  const failed = options.gate.checks.find(check => !check.ok)
  return cliErrors.failure(
    `candidate ${short(options.hash)} refused by the health gate: ${failed === undefined ? 'no check ran' : `${failed.name} (${failed.runtime}) — ${failed.detail}`}`,
    `Fix the build and promote again; the gate's output is in ${options.log}. The last known good build ${Option.match(options.current, { onNone: () => 'is still unset', onSome: id => `stays ${id}` })}.`,
    'not_applied',
  )
}

/**
 * Pins a build as last known good. Builds from the checkout unless `--from` names a dist directory, copies the build into
 * staging, runs the health gate on it, and only then moves it into the store and the `current` pointer forward. A refused
 * candidate leaves the store untouched apart from its log.
 */
const promote = (options: {
  readonly from: Option.Option<string>
  readonly source: Option.Option<string>
  readonly binaries: boolean
  readonly tests: ReadonlyArray<string>
}) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem
    const path = yield* Path.Path
    const out = yield* Output
    const paths = yield* LkgStore.paths()
    const settings = yield* LkgStore.readSettings(paths)
    const current = yield* LkgStore.readCurrent(paths)
    yield* fs.makeDirectory(paths.staging, { recursive: true })
    // The candidate under test is never a stored version: its staging directory goes whatever the outcome.
    const workdir = yield* fs.makeTempDirectoryScoped({ directory: paths.staging, prefix: 'candidate-' })
    const node = yield* nodePath
    const dist = path.join(workdir, 'dist')
    const checkout = Option.isSome(options.from) && Option.isNone(options.source) ? Option.none<string>() : yield* Checkout.find(options.source)

    if (Option.isSome(options.from)) {
      const from = path.resolve(options.from.value)
      if (!(yield* fs.exists(path.join(from, 'notre.mjs'))))
        return yield* cliErrors.failure(`${from} holds no notre.mjs`, 'Pass the folder `node apps/cli/build.ts` wrote (apps/cli/dist).', 'invalid_value')
      yield* fs.copy(from, dist)
    } else {
      if (Option.isNone(checkout))
        return yield* cliErrors.failure(
          'no NOTREcode checkout to build from',
          'Run `notre lkg promote` inside a checkout, pass --source <checkout>, or --from <dist folder>.',
          'missing_required',
        )
      yield* out.status(`building ${checkout.value} …`)
      const built = yield* Checkout.build({ checkout: checkout.value, node, dist, binaries: options.binaries })
      if (built.exitCode !== 0 || !(yield* fs.exists(path.join(dist, 'notre.mjs'))))
        return yield* cliErrors.failure(
          `the build failed (exit ${built.exitCode}): ${built.stderr.trim().split('\n').slice(-3).join(' · ')}`,
          `Fix it and run \`node apps/cli/build.ts\` in ${checkout.value} until it passes, then promote again.`,
        )
    }

    const bun = yield* LkgStore.bunBinaryOf(dist)
    // The gate checks one binary and the launcher runs that one; the other would be ~60 MB nobody verified.
    if (Option.contains(bun, 'notre-bun-bytecode')) yield* fs.remove(path.join(dist, 'notre-bun'), { force: true })
    const hash = yield* LkgStore.hashTree(dist).pipe(Effect.provide(Digest.layerWebCrypto))
    const versions = yield* LkgStore.listVersions(paths)
    const same = versions.find(version => version.hash === hash)
    if (same !== undefined && Option.contains(current, same.id)) {
      yield* render({ promoted: false, current: same }, out.line(`already current: ${same.id} (notre ${same.version}) is this exact build`))
      return
    }

    yield* out.status(`gating ${short(hash)} …`)
    const gate = yield* runGate({
      dist,
      workdir,
      node,
      liveHome: paths.home,
      liveDatabase: yield* LkgData.liveDatabase(paths.home),
      bun,
      checkout,
      tests: [...settings.gateTests, ...options.tests],
    })
    const stamp = (yield* nowIso).replaceAll(/[:.]/g, '-')
    if (!gate.ok) {
      const log = path.join(paths.logs, `gate-${short(hash)}-${stamp}.log`)
      yield* fs.makeDirectory(paths.logs, { recursive: true })
      yield* fs.writeFileString(log, gate.log)
      yield* Effect.forEach(gate.checks, check => out.status(`  ${check.ok ? '✓' : '✗'} ${check.name} (${check.runtime}): ${check.detail}`), { discard: true })
      return yield* refusal({ gate, hash, log, current })
    }

    const id = `${gate.version}-${short(hash)}`
    const directory = path.join(paths.versions, id)
    yield* fs.remove(directory, { recursive: true, force: true })
    yield* fs.makeDirectory(directory, { recursive: true })
    yield* fs.rename(dist, path.join(directory, 'dist'))
    const builtAt = Option.match(
      Option.flatMap(yield* Effect.option(fs.stat(path.join(directory, 'dist', 'notre.mjs'))), info => info.mtime),
      {
        onNone: () => '',
        onSome: date => date.toISOString(),
      },
    )
    const manifest: LkgManifest = {
      schemaVersion: 1,
      id,
      version: gate.version,
      hash,
      builtAt,
      promotedAt: yield* nowIso,
      source: Option.isSome(checkout) ? yield* Checkout.describe(checkout.value) : null,
      node,
      entries: { node: 'dist/notre.mjs', bun: Option.getOrNull(Option.map(bun, name => `dist/${name}`)) },
      migrations: gate.migrations,
      checks: gate.checks,
    }
    yield* fs.writeFileString(path.join(directory, 'gate.log'), gate.log)
    yield* fs.writeFileString(path.join(directory, 'node-path'), node)
    yield* LkgStore.writeManifest({ directory, manifest })
    yield* LkgStore.setCurrent({ paths, id })
    const pruned = yield* LkgStore.prune({ paths, keep: settings.keep, current: id })
    yield* render(
      { promoted: true, current: manifest, previous: Option.getOrNull(current), pruned },
      Effect.gen(function* () {
        yield* out.line(`promoted ${id} (notre ${gate.version}) · ${checksLine(gate.checks)}`)
        if (Option.isSome(current) && current.value !== id) yield* out.line(`previous ${current.value} · \`notre lkg rollback\` goes back to it`)
        if (pruned.length > 0) yield* out.line(`pruned   ${pruned.join(', ')} (keep ${settings.keep})`)
      }),
    )
  }).pipe(Effect.scoped)

/**
 * Points `current` at an earlier stored version: the one promoted before the current one, or `<id>` (a unique prefix is
 * enough). Refused when the installation's data has migrations that version does not know, unless `--force`.
 */
const rollback = Effect.fn('cli rollback')(function* (options: { readonly id: Option.Option<string>; readonly force: boolean }) {
  const out = yield* Output
  const paths = yield* LkgStore.paths()
  const versions = yield* LkgStore.listVersions(paths)
  const current = yield* LkgStore.readCurrent(paths)
  const index = Option.match(current, { onNone: () => -1, onSome: id => versions.findIndex(version => version.id === id) })
  const target = Option.match(options.id, {
    onNone: () => Option.fromNullishOr(versions[index + 1]),
    onSome: id => LkgStore.findVersion({ versions, id }),
  })
  if (Option.isNone(target))
    return yield* cliErrors.failure(
      Option.match(options.id, {
        onNone: () => 'no stored build older than the current one',
        onSome: id => `no stored build matches ${id}`,
      }),
      '`notre lkg list` shows the stored builds; `notre lkg promote` pins a new one.',
      'not_found',
    )
  if (Option.contains(current, target.value.id))
    return yield* render({ current: target.value, changed: false }, out.line(`already current: ${target.value.id}`))
  const data = yield* dataCheck({ paths, manifest: target.value })
  if (data.newer.length > 0 && !options.force)
    return yield* cliErrors.failure(
      `${target.value.id} is older than this installation's data: ${data.newer.map(row => `${row.plugin}/${row.id}`).join(', ')}`,
      'Migrations are forward-only, so it may fail on newer tables. Pick a newer build, or pass --force to point at it anyway.',
      'not_applied',
    )
  yield* LkgStore.setCurrent({ paths, id: target.value.id })
  yield* render(
    { current: target.value, previous: Option.getOrNull(current), changed: true },
    out.line(`current  ${target.value.id} (notre ${target.value.version})${Option.isSome(current) ? ` · was ${current.value}` : ''}`),
  )
})

/** Writes the `notre-lkg` launcher into the store, and a copy into `--dir` (default ~/.local/bin) so it is on PATH. */
const installShim = Effect.fn('shim install')(function* (options: { readonly dir: Option.Option<string> }) {
  const fs = yield* FileSystem.FileSystem
  const path = yield* Path.Path
  const out = yield* Output
  const paths = yield* LkgStore.paths()
  const home = Option.getOrElse(yield* Config.option(Config.String('HOME')), () => paths.home)
  const directory = path.resolve(Option.getOrElse(options.dir, () => path.join(home, '.local', 'bin')))
  const script = shimScript({ home: paths.home, root: paths.root })
  const targets = [paths.shim, path.join(directory, 'notre-lkg')]
  yield* Effect.forEach(
    targets,
    target =>
      Effect.gen(function* () {
        yield* fs.makeDirectory(path.dirname(target), { recursive: true })
        yield* fs.writeFileString(target, script)
        yield* fs.chmod(target, 0o755)
      }),
    { discard: true },
  )
  const searchPath = Option.getOrElse(yield* Config.option(Config.String('PATH')), () => '').split(':')
  const onPath = searchPath.includes(directory)
  yield* render(
    { written: targets, onPath },
    Effect.gen(function* () {
      const rows: ReadonlyArray<KeyValue> = [
        ...targets.map(target => ({ key: 'wrote', value: target })),
        {
          key: 'path',
          value: onPath
            ? presentation.statusLabel('ok', { word: `${directory} is on PATH` })
            : presentation.statusLabel('warning', { word: `${directory} is not on PATH` }),
        },
        ...(onPath ? [] : [{ key: 'next', value: `add ${directory} to PATH` }]),
        { key: 'run', value: '`notre-lkg <arguments>` runs the last known good build' },
      ]
      yield* Effect.forEach(block(rows), text => out.line(text), { discard: true })
    }),
  )
})

const configure = Effect.fn('cli configure')(function* (options: {
  readonly autoFallback: Option.Option<'on' | 'off'>
  readonly keep: Option.Option<number>
  readonly gateTests: Option.Option<string>
}) {
  const out = yield* Output
  const paths = yield* LkgStore.paths()
  const before = yield* LkgStore.readSettings(paths)
  if (Option.isSome(options.keep) && (options.keep.value < 1 || options.keep.value > 100))
    return yield* cliErrors.failure(`--keep ${options.keep.value} is out of range`, 'Keep between 1 and 100 versions.', 'invalid_value')
  const settings = {
    autoFallback: Option.match(options.autoFallback, { onNone: () => before.autoFallback, onSome: value => value === 'on' }),
    keep: Option.getOrElse(options.keep, () => before.keep),
    gateTests: Option.match(options.gateTests, {
      onNone: () => before.gateTests,
      onSome: value =>
        value
          .split(',')
          .map(item => item.trim())
          .filter(item => item.length > 0),
    }),
  }
  const changed = Option.isSome(options.autoFallback) || Option.isSome(options.keep) || Option.isSome(options.gateTests)
  if (changed) yield* LkgStore.writeSettings({ paths, settings })
  yield* render(
    settings,
    Effect.gen(function* () {
      const rows: ReadonlyArray<KeyValue> = [
        { key: 'autoFallback', value: settings.autoFallback ? 'on' : 'off' },
        { key: 'keep', value: `${settings.keep}` },
        { key: 'gateTests', value: settings.gateTests.length === 0 ? '(none)' : settings.gateTests.join(', ') },
        ...(changed ? [{ key: 'wrote', value: paths.settings }] : []),
      ]
      yield* Effect.forEach(presentation.keyValues(rows, { column: 12, width: 80 }), text => out.line(text), { discard: true })
    }),
  )
})

/** The `notre lkg` commands, grouped so the module has one export. */
export const lkg = { status, list, promote, rollback, installShim, configure }
