import * as NodeRuntime from '@effect/platform-node/NodeRuntime'
import { Host } from '@notrecode/host'
import * as NodeServices from '@effect/platform-node/NodeServices'
import { Config, Console, Effect, FileSystem, Option, Path, Schema, Stdio } from 'effect'
import * as Digest from 'effect/crypto/Digest'
import { FetchHttpClient, HttpClient, HttpClientRequest } from 'effect/http'
import { ChildProcess, ChildProcessSpawner } from 'effect/process'

/**
 * `npx @notrecode/setup`: the same build a release binary is, fetched from the release archive, checked against the
 * release's own `SHA256SUMS`, then run as `setup --web` with this terminal's stdio. It exists for a person who has Node
 * and no `notre`; what it runs is the asset the docs one-liner installs, not a second setup implementation.
 *
 * Cached by content hash (`<cache>/setup/<sha256>/<asset>`), so a rerun neither downloads nor re-verifies, and a new
 * release lands in a new directory instead of overwriting a binary another process is running.
 *
 * Publishing the npm package (its name, owner and workflow) is a distribution decision this command cannot make: it runs
 * from a checkout today (`node apps/cli/src/setup-npx.ts`), and its two knobs let a test point it at a local directory of
 * the release's shape.
 */

/** A step that could not complete, with the one thing the person can do about it. */
export class SetupBootstrapFailure extends Schema.TaggedError<SetupBootstrapFailure>()('SetupBootstrapFailure', {
  message: Schema.String,
  hint: Schema.String,
}) {}

/** The asset `apps/cli/build.ts --targets` writes and the release workflow uploads; none when this platform has none. */
const releaseAsset = (platform: string, arch: string): Option.Option<string> => {
  const known = new Map([
    ['darwin-arm64', 'notre-darwin-arm64'],
    ['darwin-x64', 'notre-darwin-x64'],
    ['linux-x64', 'notre-linux-x64'],
    ['linux-arm64', 'notre-linux-arm64'],
  ])
  return Option.fromNullishOr(known.get(`${platform}-${arch}`))
}

/** The hash `SHA256SUMS` lists for one asset; an asset it does not list is a broken release, never a skipped check. */
const expectedChecksum = (sums: string, asset: string): string | SetupBootstrapFailure => {
  for (const line of sums.split('\n')) {
    const [hash = '', name = ''] = line.trim().split(/\s+/u)
    if (name !== asset) continue
    if (!/^[0-9a-f]{64}$/u.test(hash))
      return new SetupBootstrapFailure({
        message: `SHA256SUMS lists ${asset} with a hash that is not 64 hex characters`,
        hint: 'Rerun once the release upload finished, or download the asset by hand and check it against the sums yourself.',
      })
    return hash
  }
  return new SetupBootstrapFailure({
    message: `SHA256SUMS does not list ${asset}`,
    hint: 'The release is incomplete, or NOTRECODE_SETUP_RELEASE_BASE points at the wrong folder: check the releases page.',
  })
}

const fetchFailure = (url: string, detail: string) =>
  new SetupBootstrapFailure({
    message: `cannot fetch ${url}: ${detail}`,
    hint: 'Check the network and any proxy settings, then run the setup bootstrap again.',
  })

/** How the release's bytes arrive: an HTTPS GET in production, a directory of the same shape in a test. */
export type ReleaseFetcher = (url: string) => Effect.Effect<Uint8Array, SetupBootstrapFailure, HttpClient.HttpClient>

const httpFetch: ReleaseFetcher = url =>
  Effect.flatMap(HttpClient.HttpClient, client =>
    client.execute(HttpClientRequest.get(url)).pipe(
      Effect.mapError(cause => fetchFailure(url, cause.message)),
      Effect.flatMap(response =>
        response.status >= 400
          ? Effect.fail(fetchFailure(url, `HTTP ${response.status}`))
          : response.arrayBuffer.pipe(
              Effect.mapError(cause => fetchFailure(url, cause.message)),
              Effect.map(buffer => new Uint8Array(buffer)),
            ),
      ),
    ),
  )

const sha256 = (bytes: Uint8Array) => Effect.flatMap(Effect.service(Digest.Digest), digest => digest.digestHex(Digest.sha256, bytes))

/**
 * The verified binary, downloaded once: `SHA256SUMS` first (it names the hash that also names the cache directory), then
 * the asset, whose bytes must hash to that entry before they are written anywhere.
 */
export const installSetupBinary = Effect.fn('setup binary install')(function* (options: {
  readonly base: string
  readonly asset: string
  readonly cache: string
  /** Defaults to the HTTPS release fetch; a test passes the same directory's bytes from disk. */
  readonly fetch?: ReleaseFetcher
}): Effect.fn.Return<string, SetupBootstrapFailure, FileSystem.FileSystem | Path.Path | Digest.Digest | HttpClient.HttpClient> {
  const fs = yield* FileSystem.FileSystem
  const path = yield* Path.Path
  const fetch = options.fetch ?? httpFetch
  const sums = yield* fetch(`${options.base}/SHA256SUMS`)
  const expected = expectedChecksum(new TextDecoder().decode(sums), options.asset)
  if (typeof expected !== 'string') return yield* expected
  const directory = path.join(options.cache, expected)
  const binary = path.join(directory, options.asset)
  const cached = yield* fs.exists(binary).pipe(
    Effect.mapError(
      () =>
        new SetupBootstrapFailure({
          message: `cannot read the download cache at ${directory}`,
          hint: 'Point NOTRECODE_SETUP_CACHE at a readable folder and run the setup bootstrap again.',
        }),
    ),
  )
  if (cached) return binary
  const bytes = yield* fetch(`${options.base}/${options.asset}`)
  const actual = yield* sha256(bytes)
  if (actual !== expected)
    return yield* new SetupBootstrapFailure({
      message: `the downloaded ${options.asset} does not match its SHA256SUMS entry`,
      hint: 'Nothing was run. Retry; if it keeps failing the asset is wrong, so install with the docs one-liner and check the sum by hand.',
    })
  yield* fs.makeDirectory(directory, { recursive: true }).pipe(
    Effect.mapError(
      () =>
        new SetupBootstrapFailure({
          message: `cannot create the download cache at ${directory}`,
          hint: 'Point NOTRECODE_SETUP_CACHE at a writable folder and run the setup bootstrap again.',
        }),
    ),
  )
  yield* fs.writeFile(binary, bytes, { mode: 0o755 }).pipe(
    Effect.mapError(
      () =>
        new SetupBootstrapFailure({
          message: `cannot write ${binary}`,
          hint: 'Point NOTRECODE_SETUP_CACHE at a writable folder and run the setup bootstrap again.',
        }),
    ),
  )

  return binary
})

/** Run the verified binary as `setup --web` with this terminal's stdio, and hand its exit code back unchanged. */
export const runSetup = Effect.fn('setup run')(function* (options: { readonly binary: string; readonly args: ReadonlyArray<string> }) {
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner
  const child = yield* spawner.spawn(
    ChildProcess.make(options.binary, ['setup', '--web', ...options.args], { stdin: 'inherit', stdout: 'inherit', stderr: 'inherit' }),
  )
  return yield* child.exitCode
})

/** What a binary is called here and where its downloads live: the three settings are the whole configuration. */
const settings = Effect.gen(function* () {
  const path = yield* Path.Path
  const host = yield* Host
  const asset = releaseAsset(host.platform, host.arch)
  if (Option.isNone(asset))
    return yield* new SetupBootstrapFailure({
      message: `NOTREcode has no release build for ${host.platform}-${host.arch}`,
      hint: 'Run NOTREcode from sources instead: clone the repository, then `node apps/cli/src/main.ts setup --web` (Node 24 or newer).',
    })
  const base = Option.getOrElse(
    yield* Config.option(Config.String('NOTRECODE_SETUP_RELEASE_BASE')),
    () => 'https://github.com/astahmer/notrecode/releases/latest/download',
  )
  const explicit = Option.getOrUndefined(yield* Config.option(Config.String('NOTRECODE_SETUP_CACHE')))
  const xdg = Option.getOrUndefined(yield* Config.option(Config.String('XDG_CACHE_HOME')))
  const home = Option.getOrElse(yield* Config.option(Config.String('HOME')), () => '.')

  const root = explicit !== undefined && explicit !== '' ? explicit : xdg !== undefined && xdg !== '' ? `${xdg}/notrecode` : `${home}/.cache/notrecode`
  return { asset: asset.value, base, cache: path.join(root, 'setup') }
})

const program = Effect.gen(function* () {
  const host = yield* Host
  const resolved = yield* settings
  const binary = yield* installSetupBinary(resolved)
  const args = yield* (yield* Stdio.Stdio).args
  const code = yield* runSetup({ binary, args })
  return yield* host.setExitCode(Number(code))
})

// Only when it is the entry point: a test imports the two functions above and must not start a download, or exit. A
// failure is reported as the person's next step and exit 1, not as a defect trace: nothing here is a bug in the command.
if (import.meta.main)
  program.pipe(
    Effect.scoped,
    Effect.catchTag('SetupBootstrapFailure', error =>
      Console.error(`${error.message}\n${error.hint}`).pipe(Effect.andThen(Effect.flatMap(Host, host => host.setExitCode(1)))),
    ),
    Effect.provide(Digest.layerWebCrypto),
    Effect.provide(FetchHttpClient.layer),
    Effect.provide(NodeServices.layer),
    NodeRuntime.runMain,
  )
