import { PluginManifest } from '@notrecode/runtime'
import { captureProcess } from '@notrecode/kernel/bounded-output'
import { Duration, Effect, FileSystem, Match, Option, Path, Schema } from 'effect'
import type { PluginOperationFailed, PluginSource, Resolved } from './contracts.ts'
import { Store } from './store.ts'

/** What a source command prints (a resolved ref, a packed file name) is short; a megabyte bounds a broken one. */
const maxOutputBytes = 1024 * 1024

/** Runs a program (never a shell) and returns its trimmed stdout; a nonzero exit fails with stderr and `hint`. */
const runCommand = Effect.fn('plugin source command')(function* (options: {
  readonly command: string
  readonly args: ReadonlyArray<string>
  readonly cwd: string
  readonly hint: string
  readonly timeout?: Duration.Input
}) {
  const result = yield* captureProcess({
    command: options.command,
    args: options.args,
    cwd: options.cwd,
    timeout: options.timeout ?? '2 minutes',
    maxBytes: maxOutputBytes,
  }).pipe(
    Effect.mapError(error => Store.failed(error._tag === 'OutputCut' ? error.message : `${options.command} could not run: ${error.message}`, options.hint)),
  )
  if (result.timedOut) return yield* Store.failed(`${options.command} ${options.args[0] ?? ''} did not finish in time`, options.hint)
  const { exitCode, stdout, stderr } = result
  if (exitCode !== 0)
    return yield* Store.failed(`${options.command} ${options.args.join(' ')} exited with ${exitCode}: ${stderr.trim() || stdout.trim()}`, options.hint)

  return stdout.trim()
})

const gitHint = 'Check the URL and ref (`git ls-remote <url>`), that git is installed, and your access to the repository.'
const npmHint = 'Check the package name and version (`npm view <spec> version`), that npm is installed, and the registry you are logged in to.'

/** The bare word an install takes as a plugin id, when no directory, git URL or npm package answered. */
const installedId = /^[a-z0-9][a-z0-9-]*$/u

/** An npm package as a person types it: `name`, `@scope/name`, either with `@range`. */
const npmName = /^(?:@[a-z0-9][a-z0-9._~-]*\/)?[a-z0-9][a-z0-9._~-]*(?:@[^\s/]+)?$/u

/** A packed package anywhere on the web (a release asset, an R2 or S3 object): `npm pack` reads the URL itself. */
const tarballUrl = /^https?:\/\/[^\s#?]+\.(?:tgz|tar\.gz)(?:[?#]\S*)?$/u

/**
 * Parses what a person types: `npm:<spec>`, a tarball URL, a git URL (`git+…`, `github:owner/repo`, `git@…`, `….git`,
 * `file://…` pointing at a repository) with `#ref`, a local directory (relative to `cwd`), or a bare npm name (`name`,
 * `@scope/name`, `name@range`). A bare word that names an already-installed plugin id is refused with what acts on that
 * installation (`installedHint`), so `notre plugins add backlog` never fetches an npm package of that name; anything else is
 * refused with the forms an install takes.
 */
const parseSource = Effect.fn('source parse')(function* (options: {
  readonly source: string
  readonly path?: string | undefined
  readonly cwd: string
  /** Asked only after npm, git and the directory check, and only for a bare id with no subpath. */
  readonly installedHint?: ((id: string) => Effect.Effect<boolean, PluginOperationFailed, FileSystem.FileSystem>) | undefined
}) {
  const path = yield* Path.Path
  const fs = yield* FileSystem.FileSystem
  const text = options.source.trim()
  const noSubpath = options.path === undefined || options.path === ''
  const subpath = noSubpath ? {} : { path: options.path }
  if (text.startsWith('npm:')) return { _tag: 'Npm', spec: text.slice(4) } satisfies PluginSource
  if (tarballUrl.test(text)) return { _tag: 'Npm', spec: text } satisfies PluginSource
  const [base = '', ref] = text.split('#')
  const withRef = ref === undefined || ref === '' ? {} : { ref }
  if (base.startsWith('github:')) return { _tag: 'Git', url: `https://github.com/${base.slice(7)}.git`, ...withRef, ...subpath } satisfies PluginSource
  if (base.startsWith('git+')) return { _tag: 'Git', url: base.slice(4), ...withRef, ...subpath } satisfies PluginSource
  if (base.startsWith('git@') || base.endsWith('.git') || /^https?:\/\//u.test(base))
    return { _tag: 'Git', url: base, ...withRef, ...subpath } satisfies PluginSource
  const directory = path.resolve(options.cwd, base.startsWith('file://') ? base.slice(7) : base)
  if (yield* fs.exists(path.join(directory, '.git'))) return { _tag: 'Git', url: directory, ...withRef, ...subpath } satisfies PluginSource
  if (yield* fs.exists(directory))
    return { _tag: 'Local', path: options.path === undefined ? directory : path.join(directory, options.path) } satisfies PluginSource
  const hint = options.installedHint
  if (noSubpath && installedId.test(text) && hint !== undefined && (yield* hint(text)))
    return yield* Store.failed(
      `${text} is already installed`,
      `Run notre plugins onboarding ${text} to see its setup, or notre plugins update ${text} to update it.`,
    )
  if (noSubpath && npmName.test(text)) return { _tag: 'Npm', spec: text } satisfies PluginSource
  return yield* Store.failed(
    `${text} is neither a directory, a git URL nor an npm package`,
    'Pass a local directory (./plugin), a git URL (github:owner/repo#tag, git+https://…, …/repo.git), a tarball URL (https://…/plugin.tgz) or an npm package (name, @scope/name).',
  )
})

const describeSource = (source: PluginSource): string =>
  Match.valueTags(source, {
    Local: local => local.path,
    Git: git => `${git.url}${git.ref === undefined ? '' : `#${git.ref}`}${git.path === undefined ? '' : ` (${git.path})`}`,
    Npm: npm => (tarballUrl.test(npm.spec) ? npm.spec : `npm:${npm.spec}`),
    Standard: standard => `notrecode:standard (${standard.package})`,
  })

const decodePacked = Schema.decodeUnknownEffect(Schema.fromJsonString(Schema.Array(Schema.Struct({ filename: Schema.String, version: Schema.String }))))

const isJsonObject = Schema.is(Schema.Record(Schema.String, Schema.Json))

/**
 * Fetches a source into `stage` and returns the directory that holds the plugin, plus what the source resolved to.
 * `pin` (from a lockfile) fetches that exact commit or version instead of following the ref or range.
 */
const fetchSource = Effect.fn('source fetch')(function* (options: {
  readonly source: PluginSource
  readonly stage: string
  readonly pin?: Resolved | undefined
}) {
  const path = yield* Path.Path
  const fs = yield* FileSystem.FileSystem
  return yield* Match.valueTags(options.source, {
    Local: local =>
      Effect.gen(function* () {
        if (!(yield* fs.exists(local.path)))
          return yield* Store.failed(`${local.path} does not exist`, 'Pass an existing directory, or install from git or npm.')

        return { root: local.path, resolved: {} satisfies Resolved, tag: false }
      }),
    Git: git =>
      Effect.gen(function* () {
        const checkout = path.join(options.stage, 'git')
        yield* runCommand({ command: 'git', args: ['clone', '--quiet', git.url, checkout], cwd: options.stage, hint: gitHint })
        const target = options.pin?.commit ?? git.ref
        if (target !== undefined) yield* runCommand({ command: 'git', args: ['checkout', '--quiet', '--detach', target], cwd: checkout, hint: gitHint })
        const commit = yield* runCommand({ command: 'git', args: ['rev-parse', 'HEAD'], cwd: checkout, hint: gitHint })
        // A tag is meant to stay on one commit; a branch is meant to move. `git tag --list <ref>` prints the ref only for a tag.
        const tag =
          git.ref !== undefined &&
          options.pin === undefined &&
          (yield* runCommand({ command: 'git', args: ['tag', '--list', git.ref], cwd: checkout, hint: gitHint })) === git.ref

        return { root: git.path === undefined ? checkout : path.join(checkout, git.path), resolved: { commit } satisfies Resolved, tag }
      }),
    Npm: npm =>
      Effect.gen(function* () {
        // A tarball URL is its own pin: the lock's integrity proves the bytes did not change.
        const spec = options.pin?.version === undefined || tarballUrl.test(npm.spec) ? npm.spec : `${packageName(npm.spec)}@${options.pin.version}`
        const packed = yield* runCommand({
          command: 'npm',
          args: ['pack', spec, '--ignore-scripts', '--json', '--pack-destination', options.stage],
          cwd: options.stage,
          hint: npmHint,
        })
        const decoded = yield* decodePacked(packed).pipe(Effect.mapError(() => Store.failed(`npm pack printed an unexpected result for ${spec}`, npmHint)))
        const first = decoded[0]
        if (first === undefined) return yield* Store.failed(`npm pack produced nothing for ${spec}`, npmHint)
        const unpacked = path.join(options.stage, 'npm')
        yield* fs.makeDirectory(unpacked, { recursive: true })
        yield* runCommand({
          command: 'tar',
          args: ['-xzf', path.join(options.stage, first.filename), '-C', unpacked],
          cwd: options.stage,
          hint: 'Check that tar is installed.',
        })

        return { root: path.join(unpacked, 'package'), resolved: { version: first.version } satisfies Resolved, tag: false }
      }),
    Standard: standard =>
      Effect.fail(
        Store.failed(
          `${standard.package} comes from the standard pack, which is installed together with the notre binary`,
          'Reinstall notrecode with its installer (install.sh), which installs the binary and its standard pack as one pair.',
        ),
      ),
  })
})

/** `@scope/name@range` → `@scope/name`. */
const packageName = (spec: string) => {
  const at = spec.lastIndexOf('@')
  return at > 0 ? spec.slice(0, at) : spec
}

const PackageJson = Schema.Struct({
  name: Schema.optionalKey(Schema.String),
  version: Schema.optionalKey(Schema.String),
  description: Schema.optionalKey(Schema.String),
  notrecode: Schema.optionalKey(Schema.Json),
})

const decodeManifest = (value: unknown, file: string) =>
  Schema.decodeUnknownEffect(PluginManifest)(value, { onExcessProperty: 'error', errors: 'all' }).pipe(
    Effect.mapError(error =>
      Store.failed(`${file} is not a valid plugin manifest: ${error.message}`, 'Fix the reported keys; the plugin-manager README documents the manifest.'),
    ),
  )

/** `notrecode.plugin.json`, else the `notrecode` field of `package.json` (name, version and description fill the gaps). */
const readManifest = Effect.fn('manifest read')(function* (root: string) {
  const path = yield* Path.Path
  const fs = yield* FileSystem.FileSystem
  const file = path.join(root, 'notrecode.plugin.json')
  const own = yield* Store.readJsonObject(file)
  const manifest = Option.isSome(own)
    ? yield* decodeManifest(own.value, file)
    : yield* Effect.gen(function* () {
        const packageFile = path.join(root, 'package.json')
        const raw = yield* Store.readJsonObject(packageFile)
        if (Option.isNone(raw) || raw.value['notrecode'] === undefined)
          return yield* Store.failed(
            `${root} holds no plugin manifest`,
            'Add a notrecode.plugin.json ({ "id", "entry", … }) or a "notrecode" field to package.json; see the plugin-manager README.',
          )
        const pkg = yield* Schema.decodeUnknownEffect(PackageJson)(raw.value).pipe(
          Effect.mapError(error => Store.failed(`${packageFile}: ${error.message}`, 'Fix package.json.')),
        )
        const fields = isJsonObject(pkg.notrecode) ? pkg.notrecode : {}
        // package.json fills the gaps the `notrecode` field leaves; the field itself wins.
        const gaps: Record<string, Schema.Json> = {}
        if (pkg.version !== undefined) gaps['version'] = pkg.version
        if (pkg.description !== undefined) gaps['description'] = pkg.description
        return yield* decodeManifest({ ...gaps, ...fields }, packageFile)
      })
  if (manifest.entry === undefined)
    return yield* Store.failed(`the manifest of ${manifest.id} names no entry`, 'Set "entry" to the plugin module (its default export is definePlugin(...)).')
  if (!(yield* fs.exists(path.join(root, manifest.entry))))
    return yield* Store.failed(
      `the entry ${manifest.entry} of ${manifest.id} does not exist`,
      'Fix "entry" in the manifest; it is relative to the manifest file.',
    )

  return { ...manifest, entry: manifest.entry }
})

/** Where plugins come from: parse what a person types, fetch it (directory, git, npm) and read its manifest. */
export class Sources {
  static readonly runCommand = runCommand
  static readonly parseSource = parseSource
  static readonly describeSource = describeSource
  static readonly fetchSource = fetchSource
  static readonly readManifest = readManifest
}
