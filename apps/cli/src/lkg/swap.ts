import { Clock, Effect, FileSystem, Option, Path, Schema } from 'effect'
import * as Digest from 'effect/crypto/Digest'
import { FetchHttpClient, HttpClient, HttpClientRequest } from 'effect/http'
import { type CliFailure, cliErrors } from '../errors.ts'
import { compareVersions } from './install-kind.ts'
import { capture } from './process.ts'
import { WallClock } from '@notrecode/runtime-contracts/wall-clock'

/**
 * `notre upgrade` for a released binary: the one install kind that can replace itself. Resolves the newest `cli-v*`
 * release on the repository — installed only when it is newer than the running version — then downloads this machine's
 * asset, verifies its SHA-256 against the release `SHA256SUMS`
 * (and its provenance with `gh` when the release came from the repository itself), runs it once so a binary that does
 * not start is refused, and only then renames it over the running one. The bytes it replaced stay beside it as
 * `<binary>.previous`, and a record in the LKG store lets `notre upgrade --rollback` put them back.
 *
 * Digests and provenance: `releases.verify` (plugins/ai-accounts) is the fleet path for the same rule — a same-origin
 * checksum detects corruption, never proves who built the bytes — so the swap checks the attestation too and records
 * what it could check, instead of claiming a verified digest is a verified build.
 */

/** The four assets `node apps/cli/build.ts --targets` builds and `.github/workflows/release-cli.yml` publishes. */
const releases = ['darwin-arm64', 'darwin-x64', 'linux-x64', 'linux-arm64'] as const
type ReleaseAsset = (typeof releases)[number]

/** This machine's release asset; `None` on a platform notrecode publishes no binary for. */
const targetOf = (host: { readonly platform: string; readonly arch: string }): Option.Option<ReleaseAsset> => {
  const arch = host.arch === 'arm64' || host.arch === 'aarch64' ? 'arm64' : host.arch === 'x64' || host.arch === 'amd64' ? 'x64' : host.arch
  const name = `${host.platform}-${arch}`
  const found = releases.find(asset => asset === name)
  return found === undefined ? Option.none() : Option.some(found)
}

/** Where the releases live by default; `NOTRECODE_RELEASE_API` / `NOTRECODE_RELEASE_REPO` point a fork or a mirror elsewhere. */
const defaultReleaseApi = 'https://api.github.com/repos/astahmer/notrecode/releases?per_page=30'
const defaultReleaseRepository = 'astahmer/notrecode'

const ReleaseFile = Schema.Struct({ name: Schema.String, browser_download_url: Schema.String })
const Release = Schema.Struct({
  tag_name: Schema.String,
  draft: Schema.Boolean,
  prerelease: Schema.Boolean,
  assets: Schema.Array(ReleaseFile),
})
const ReleaseList = Schema.fromJsonString(Schema.Array(Release))

const Tag = /^cli-v(.+)$/u
const Version = /^notre (\S+)/mu
const Hex = /^[0-9a-f]{64}$/u

/** What the swap keeps in the LKG store: enough to name the binary `--rollback` restores. */
const ReleaseRecord = Schema.Struct({
  schemaVersion: Schema.Literal(1),
  target: Schema.String,
  asset: Schema.String,
  version: Schema.String,
  tag: Schema.String,
  digest: Schema.String,
  previous: Schema.NullOr(Schema.Struct({ version: Schema.String, digest: Schema.String })),
  at: Schema.String,
})
type ReleaseRecord = typeof ReleaseRecord.Type

interface ReleaseReport {
  /** `swap` installed a release, `check` only resolved one, `current` found nothing newer to install, `rollback` put the
   * previous binary back. */
  readonly action: 'swap' | 'check' | 'current' | 'rollback'
  readonly target: string
  /** The version now at `target` (`check`: the one an upgrade would install; `current`: the running one). */
  readonly version: string
  readonly asset: string
  readonly digest: string
  /** The binary this swap replaced, or (a rollback) the one it moved aside. */
  readonly previous: { readonly version: string; readonly digest: string } | null
  /** What could be proven about who built these bytes. */
  readonly attestation: 'verified' | 'unavailable' | 'not-checked'
  readonly applied: boolean
}

interface ReleasePick {
  readonly version: string
  readonly tag: string
  readonly assetUrl: string
  readonly sumsUrl: string
}

/** The newest non-draft, non-prerelease `cli-v*` release that publishes this machine's asset and its `SHA256SUMS`. */
const pickRelease = (options: { readonly list: ReadonlyArray<typeof Release.Type>; readonly asset: ReleaseAsset }): Option.Option<ReleasePick> => {
  const candidates = options.list.flatMap(release => {
    const version = Tag.exec(release.tag_name)?.[1]
    if (version === undefined || release.draft || release.prerelease) return []
    const asset = release.assets.find(file => file.name === `notre-${options.asset}`)
    const sums = release.assets.find(file => file.name === 'SHA256SUMS')
    if (asset === undefined || sums === undefined) return []
    return [{ version, tag: release.tag_name, assetUrl: asset.browser_download_url, sumsUrl: sums.browser_download_url }]
  })
  return Option.fromNullishOr([...candidates].sort((left, right) => compareVersions(right.version, left.version))[0])
}

/** The hash `SHA256SUMS` names for one asset, as the release workflow writes it (`<hash>  notre-<target>`). */
const expectedDigest = (options: { readonly sums: string; readonly asset: string }): Option.Option<string> =>
  Option.fromNullishOr(
    options.sums
      .split('\n')
      .map(line => line.trim().split(/\s+/u))
      .find(parts => parts[1] === `notre-${options.asset}` || parts[1] === `*notre-${options.asset}`)?.[0],
  )

const unreachable = (url: string, error: unknown) =>
  cliErrors.failure(
    `cannot read ${url}: ${error instanceof Error ? error.message : String(error)}`,
    'Check the network and any proxy settings, then run `notre upgrade` again; nothing changed.',
  )

const fetchText = Effect.fn('text fetch')(function* (url: string) {
  const client = yield* HttpClient.HttpClient
  const response = yield* client.execute(HttpClientRequest.get(url)).pipe(
    Effect.mapError(error => unreachable(url, error)),
    Effect.timeoutOption('2 minutes'),
  )
  if (Option.isNone(response))
    return yield* cliErrors.failure(`reading ${url} took longer than 2 minutes`, 'Check the network, then run `notre upgrade` again; nothing changed.')
  const body = yield* response.value.text.pipe(Effect.mapError(error => unreachable(url, error)))
  if (response.value.status !== 200)
    return yield* cliErrors.failure(
      `${url} answered HTTP ${String(response.value.status)}`,
      'The release is incomplete or the origin is wrong; check `NOTRECODE_RELEASE_API`, then run `notre upgrade` again.',
    )

  return body
})

const fetchBytes = Effect.fn('bytes fetch')(function* (url: string) {
  const client = yield* HttpClient.HttpClient
  const response = yield* client.execute(HttpClientRequest.get(url)).pipe(
    Effect.mapError(error => unreachable(url, error)),
    Effect.timeoutOption('10 minutes'),
  )
  if (Option.isNone(response))
    return yield* cliErrors.failure(`downloading ${url} took longer than 10 minutes`, 'Check the network, then run `notre upgrade` again; nothing changed.')
  if (response.value.status !== 200)
    return yield* cliErrors.failure(
      `${url} answered HTTP ${String(response.value.status)}`,
      'The release is incomplete: the asset `apps/cli/build.ts --targets` publishes is missing. Nothing changed.',
    )

  return new Uint8Array(yield* response.value.arrayBuffer.pipe(Effect.mapError(error => unreachable(url, error))))
})

const digestHex = (bytes: Uint8Array) =>
  Effect.gen(function* () {
    const digest = yield* Digest.Digest
    return yield* digest.digestHex(Digest.sha256, bytes)
  }).pipe(Effect.provide(Digest.layerWebCrypto))

/** The version a stored binary reports, so the report can name what it replaced. */
const versionAt = Effect.fn('version at')(function* (file: string) {
  const path = yield* Path.Path
  const ran = yield* capture({ command: file, args: ['--version'], cwd: path.dirname(file), timeout: '30 seconds' })

  return Option.fromNullishOr(Version.exec(ran.stdout)?.[1])
})

/**
 * Provenance, for a release taken from the repository itself: `gh attestation verify` checks that this repository's
 * `release-cli.yml` built the bytes. A `gh` that is installed and refuses them is a refusal; one that is missing is
 * reported as unchecked, because a mirror (`NOTRECODE_RELEASE_API`) has no attestation to check in the first place.
 */
const verifyProvenance = Effect.fn('provenance verify')(function* (options: { readonly file: string; readonly repository: string; readonly apiUrl: string }) {
  if (options.apiUrl !== defaultReleaseApi) return 'not-checked' as const
  const path = yield* Path.Path
  const gh = yield* capture({ command: 'gh', args: ['--version'], cwd: path.dirname(options.file), timeout: '30 seconds' })
  if (gh.exitCode !== 0) return 'unavailable' as const
  const verified = yield* capture({
    command: 'gh',
    args: ['attestation', 'verify', options.file, '--repo', options.repository, '--signer-workflow', `${options.repository}/.github/workflows/release-cli.yml`],
    cwd: path.dirname(options.file),
    timeout: '2 minutes',
  })
  if (verified.exitCode !== 0)
    return yield* cliErrors.failure(
      `${options.repository} did not attest these bytes: ${`${verified.stdout}${verified.stderr}`.trim().split('\n').slice(-2).join(' · ')}`,
      'The download is not proven to be a NOTREcode build. Nothing changed: run `gh auth login`, then `notre upgrade` again, or install it by hand from the release page.',
      'not_applied',
    )

  return 'verified' as const
})

/** Writes next to the target, then renames: a reader never sees half a record. */
const writeRecord = Effect.fn('record write')(function* (options: { readonly file: string; readonly record: ReleaseRecord }) {
  const fs = yield* FileSystem.FileSystem
  const path = yield* Path.Path
  const encoded = yield* Schema.encodeEffect(ReleaseRecord)(options.record)
  yield* fs.makeDirectory(path.dirname(options.file), { recursive: true })
  const temporary = `${options.file}.${WallClock.currentTimeMillis().toString(36)}.tmp`
  yield* fs.writeFileString(temporary, `${JSON.stringify(encoded, null, 2)}\n`)
  yield* fs.rename(temporary, options.file)
})

const recordFile = (store: string) => Effect.map(Effect.service(Path.Path), path => path.join(store, 'release.json'))

/**
 * Installs the newest `cli-v*` release over `target`, or — with `apply: false` — resolves what it would install and
 * changes nothing. Every refusal happens before the rename that installs the new bytes, so a refused upgrade leaves the
 * running binary, its `.previous` and the record untouched.
 */
const swapBinary = (options: {
  /** The running binary: `host.execPath` of a Bun-compiled `notre`. */
  readonly target: string
  /** The LKG store root (`notre lkg status` prints it); the record lives here. */
  readonly store: string
  readonly platform: string
  readonly arch: string
  /** `NOTRECODE_RELEASE_API`, or the repository's own releases. */
  readonly apiUrl?: string | undefined
  /** `NOTRECODE_RELEASE_REPO`, which names the workflow whose attestation is verified. */
  readonly repository?: string | undefined
  /**
   * The running version (`notre --version`). A release is installed only when it is newer than this: on the newest release
   * a swap would rewrite the same bytes and move the running binary to `.previous`, and a dev build ahead of the latest
   * release would be silently downgraded — which the `--from` path already refuses. `undefined` only for a caller with no
   * running version to compare (a fixture); `notre upgrade` always passes it.
   */
  readonly current?: string | undefined
  /**
   * The signature check over the release's `SHA256SUMS`, before any hash it lists is trusted: `notre upgrade` passes the
   * release key's (`../release-key.ts`). The swap owns the transport, the caller owns which key counts.
   */
  readonly verifySums?: ((input: { readonly sums: string; readonly sumsUrl: string }) => Effect.Effect<unknown, CliFailure>) | undefined
  readonly apply: boolean
}) =>
  Effect.gen(function* () {
    const asset = targetOf({ platform: options.platform, arch: options.arch })
    if (Option.isNone(asset))
      return yield* cliErrors.failure(
        `NOTREcode publishes no release binary for ${options.platform}/${options.arch}`,
        `Covered: ${releases.join(', ')}. Run from a checkout instead (\`pnpm install && node apps/cli/src/main.ts setup --web\`), or \`notre upgrade --run\` for this install's own update command.`,
      )
    const apiUrl = options.apiUrl ?? defaultReleaseApi
    const repository = options.repository ?? defaultReleaseRepository
    const list = yield* Schema.decodeUnknownEffect(ReleaseList)(yield* fetchText(apiUrl)).pipe(
      Effect.mapError(() =>
        cliErrors.failure(
          `${apiUrl} did not answer a release list`,
          'A release API answers a JSON array (`api.github.com/repos/<owner>/<repo>/releases`); check `NOTRECODE_RELEASE_API`.',
        ),
      ),
    )
    const pick = pickRelease({ list, asset: asset.value })
    if (Option.isNone(pick))
      return yield* cliErrors.failure(
        `no cli-v* release publishes notre-${asset.value} with a SHA256SUMS`,
        'Nothing can be verified without a checksum: publish the release (`cli-v*` tag), or install by hand from the release page. Nothing changed.',
      )
    // The newest release is not automatically an upgrade. On it, the swap would rewrite the same bytes and move the
    // running binary aside for nothing; ahead of it (a dev build), it would be a downgrade. Both stop here: no checksum,
    // no asset, no rename.
    if (options.current !== undefined && compareVersions(pick.value.version, options.current) <= 0)
      return {
        action: 'current',
        target: options.target,
        version: options.current,
        asset: asset.value,
        digest: '',
        previous: null,
        attestation: 'not-checked',
        applied: false,
      } satisfies ReleaseReport
    const sums = yield* fetchText(pick.value.sumsUrl)
    if (options.verifySums !== undefined) yield* options.verifySums({ sums, sumsUrl: pick.value.sumsUrl })
    const expected = expectedDigest({ sums, asset: asset.value })
    if (Option.isNone(expected) || !Hex.test(expected.value))
      return yield* cliErrors.failure(
        `SHA256SUMS of ${pick.value.tag} does not list notre-${asset.value} with a lowercase sha256`,
        'The release is broken, so nothing was installed. Publish it again, or install this version by hand from the release page.',
        'not_applied',
      )
    const fs = yield* FileSystem.FileSystem
    const path = yield* Path.Path
    const previous = yield* Effect.gen(function* () {
      if (!(yield* fs.exists(options.target))) return null
      const version = yield* versionAt(options.target)
      const digest = yield* digestHex(yield* fs.readFile(options.target))

      return { version: Option.getOrElse(version, () => 'unknown'), digest }
    })

    if (!options.apply)
      return {
        action: 'check',
        target: options.target,
        version: pick.value.version,
        asset: asset.value,
        digest: expected.value,
        previous,
        attestation: 'not-checked',
        applied: false,
      } satisfies ReleaseReport

    // A read-only prefix (a nix store, a system directory) cannot be replaced in place: name that instead of letting the
    // write fail with a bare EACCES after the download.
    const writable = yield* fs.access(path.dirname(options.target), { writable: true }).pipe(
      Effect.as(true),
      Effect.orElseSucceed(() => false),
    )
    if (!writable)
      return yield* cliErrors.failure(
        `cannot write next to ${options.target}: ${path.dirname(options.target)} is read-only`,
        "A release binary replaces only an install you can write: reinstall it into a folder you own (~/.local/bin), or run this install kind's own command: `notre upgrade --run`.",
        'not_applied',
      )

    const bytes = yield* fetchBytes(pick.value.assetUrl)
    const actual = yield* digestHex(bytes)
    if (actual !== expected.value)
      return yield* cliErrors.failure(
        `the downloaded notre-${asset.value} does not match SHA256SUMS (${actual} is not ${expected.value})`,
        'Nothing was installed. Run `notre upgrade` again; if it keeps failing the published asset is wrong, so report it.',
        'not_applied',
      )

    // Staged in the target's own directory, so the rename below is atomic on one filesystem: a running `notre` keeps its
    // inode, and a failure anywhere above leaves the installed binary alone.
    const staged = path.join(path.dirname(options.target), `.notre-${WallClock.currentTimeMillis().toString(36)}.staged`)
    const attestation = yield* Effect.gen(function* () {
      yield* fs.writeFile(staged, bytes)
      yield* fs.chmod(staged, 0o755)
      const attestation = yield* verifyProvenance({ file: staged, repository, apiUrl })
      // A binary that does not start is not an upgrade: run the staged one before it can replace anything.
      const booted = yield* capture({ command: staged, args: ['--version'], cwd: path.dirname(staged), timeout: '30 seconds' })
      const printed = Version.exec(booted.stdout)?.[1]
      if (booted.exitCode !== 0 || printed !== pick.value.version)
        return yield* cliErrors.failure(
          `notre ${pick.value.version} does not start: ${booted.stderr.trim().split('\n').at(-1) ?? `exit ${booted.exitCode}`}`,
          'Nothing was installed and the running binary is untouched. Report the broken release, or install another version by hand.',
          'not_applied',
        )
      if (yield* fs.exists(options.target)) yield* fs.rename(options.target, `${options.target}.previous`)
      yield* fs.rename(staged, options.target)
      const at = yield* Effect.map(Clock.currentTimeMillis, millis => new Date(millis).toISOString())
      yield* writeRecord({
        file: yield* recordFile(options.store),
        record: {
          schemaVersion: 1,
          target: options.target,
          asset: asset.value,
          version: pick.value.version,
          tag: pick.value.tag,
          digest: actual,
          previous,
          at,
        },
      })

      return attestation
    }).pipe(
      // A refusal or a failure after the bytes were written leaves no staged file behind.
      Effect.onError(() => fs.remove(staged, { force: true }).pipe(Effect.orDie)),
    )

    return {
      action: 'swap',
      target: options.target,
      version: pick.value.version,
      asset: asset.value,
      digest: actual,
      previous,
      attestation,
      applied: true,
    } satisfies ReleaseReport
  }).pipe(Effect.provide(FetchHttpClient.layer))

/**
 * `notre upgrade --rollback`: puts back the binary the last swap replaced, and keeps the one it moves aside as the new
 * previous, so a second `--rollback` returns to it. Three renames in one directory, so no step leaves half a binary.
 */
const rollbackBinary = Effect.fn('rollback binary')(function* (options: { readonly store: string; readonly target?: string | undefined }) {
  const fs = yield* FileSystem.FileSystem
  const file = yield* recordFile(options.store)
  if (!(yield* fs.exists(file)))
    return yield* cliErrors.failure(
      `nothing to roll back: ${options.store} holds no release record`,
      '`notre upgrade` records the binary it replaces, so there is a previous one only after an upgrade of a released binary.',
      'not_applied',
    )
  const record = yield* Schema.decodeUnknownEffect(Schema.fromJsonString(ReleaseRecord))(yield* fs.readFileString(file))
  const target = options.target ?? record.target
  const previous = `${target}.previous`
  const aside = `${target}.replaced`
  if (!(yield* fs.exists(previous)))
    return yield* cliErrors.failure(
      `nothing to roll back: ${previous} is gone`,
      `Reinstall the version you want from the release page, or promote a stored build: \`notre lkg rollback <id>\`.`,
      'not_applied',
    )
  yield* fs.rename(target, aside)
  yield* fs.rename(previous, target)
  yield* fs.rename(aside, previous)
  const at = yield* Effect.map(Clock.currentTimeMillis, millis => new Date(millis).toISOString())
  const restored = record.previous
  yield* writeRecord({
    file,
    record: {
      schemaVersion: 1,
      target,
      asset: record.asset,
      version: restored?.version ?? 'unknown',
      tag: restored === null ? record.tag : `cli-v${restored.version}`,
      digest: restored?.digest ?? '',
      previous: { version: record.version, digest: record.digest },
      at,
    },
  })

  return {
    action: 'rollback',
    target,
    version: restored?.version ?? 'unknown',
    asset: record.asset,
    digest: restored?.digest ?? '',
    previous: { version: record.version, digest: record.digest },
    attestation: 'not-checked',
    applied: true,
  } satisfies ReleaseReport
})

/**
 * The swap's three entry points: this machine's release asset, installing the newest `cli-v*` release, and undoing the
 * last one. One object, so a caller names what it acts on (`ReleaseSwap.swap`) rather than a bag of helpers.
 */
export class ReleaseSwap {
  /** This machine's release asset; `None` on a platform notrecode publishes no binary for. */
  static readonly targetOf = targetOf
  /** Installs the newest `cli-v*` release over `target`, or with `apply: false` resolves it and changes nothing. */
  static readonly swap = swapBinary
  /** `notre upgrade --rollback`: puts back the binary the last swap replaced. */
  static readonly rollback = rollbackBinary
}
