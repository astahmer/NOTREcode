import * as NodeServices from '@effect/platform-node/NodeServices'
import { assert, describe, it } from '@effect/vitest'
import { makeNodeHttpServer } from '@notrecode/transport'
import { Effect, FileSystem, Path, Ref, Stream } from 'effect'
import * as Digest from 'effect/crypto/Digest'
import { FetchHttpClient, HttpClient, HttpClientRequest, HttpServer, HttpServerRequest, HttpServerResponse } from 'effect/http'
import { ChildProcess, ChildProcessSpawner } from 'effect/process'

/**
 * T10 (`plans/17-verification-debt.md`): `notre update --check` names the update route the install it runs from needs.
 * `apps/cli/test/update-prefixes.system.test.ts` proves that for an npm and a pnpm install; neither is a compiled
 * binary, and the binary is the one kind that reads its own install kind from a module URL (`/$bunfs/…`) instead of
 * `argv[1]`. So this file builds the release binary the repository ships on Linux (`apps/cli/build.ts`, Bun bytecode),
 * copies it into a disposable install directory, and runs it against a release fixture answering on loopback — the
 * GitHub releases shape, and nothing else: no live release endpoint and no binary of anyone's install is read.
 *
 * What is proven: the process that runs is the compiled one, it recognizes itself as `bun-binary`, it prints the
 * documented rebuild lines and the release it would install, and `--check` downloads no asset and replaces nothing.
 * The Node bundle from the same build is the negative control: the same invocation on it cannot answer `bun-binary`.
 *
 * Nix stays owed (`plans/17`: no derivation to install). `--allow-unsigned` here is the fixture's own standing: a
 * release fixture has no copy of the release key, and Y15 owns the signature path (`update-signature.test.ts`).
 */

const root = new URL('../../../', import.meta.url)

/** The assets `build.ts --targets` publishes: a release install exists only on these four platforms. */
const releaseTargets = ['darwin-arm64', 'darwin-x64', 'linux-x64', 'linux-arm64']
/** This machine's release asset, named as `build.ts --targets` names it, so the fixture lists one it can resolve. */
const hostTarget = `${globalThis.process.platform}-${globalThis.process.arch === 'x64' ? 'x64' : globalThis.process.arch}`

/** One command: its exit code and both streams. */
const run = (command: string, args: ReadonlyArray<string>, options: { readonly cwd: string; readonly env?: Readonly<Record<string, string>> }) =>
  Effect.scoped(
    Effect.gen(function* () {
      const spawner = yield* ChildProcessSpawner.ChildProcessSpawner
      const child = yield* spawner.spawn(ChildProcess.make(command, [...args], { ...options, extendEnv: true, stdin: 'ignore' }))
      const [stdout, stderr, exitCode] = yield* Effect.all(
        [Stream.mkString(Stream.decodeText(child.stdout)), Stream.mkString(Stream.decodeText(child.stderr)), child.exitCode],
        { concurrency: 'unbounded' },
      )

      return { stdout, stderr, exitCode: Number(exitCode) }
    }),
  )

/** The header a check prints: the kind it recognized, what it recognized it from, and the version that ran. */
const reportedKind = /^installed {2}(\S+) · (.*) · notre (\S+)$/mu

/** What a check said about the install it ran from. */
const kindOf = (stdout: string) => {
  const match = reportedKind.exec(stdout)
  assert.isNotNull(match, `the check printed its installed line: ${stdout}`)
  return { kind: match[1] ?? '', evidence: match[2] ?? '', version: match[3] ?? '' }
}

const digestOf = (file: string) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem
    const digest = yield* Digest.Digest
    return yield* digest.digestHex(Digest.sha256, yield* fs.readFile(file))
  }).pipe(Effect.provide(Digest.layerWebCrypto))

/** A release newer than any build of this checkout: a check reports it, and a check installs nothing. */
const fixtureVersion = '99.0.0'
/** The hash the fixture's `SHA256SUMS` lists: a check reads it, and no asset ever matches it because none is fetched. */
const fixtureDigest = 'a'.repeat(64)

interface ReleaseFixture {
  /** What `NOTRECODE_RELEASE_API` names: the release list, in the shape `api.github.com` answers. */
  readonly apiUrl: string
  /** Every path the fixture was asked for, in order: the proof that a check fetched no asset. */
  readonly requests: Ref.Ref<ReadonlyArray<string>>
}

/**
 * A release server on loopback with one `cli-v99.0.0` release: the list, a `SHA256SUMS` naming this machine's asset,
 * and no `SHA256SUMS.sig` (404), which is what a release fixture can be and a real release cannot.
 */
const releaseFixture = Effect.gen(function* () {
  const requests = yield* Ref.make<ReadonlyArray<string>>([])
  const server = yield* makeNodeHttpServer({ port: 0, host: '127.0.0.1', websocket: { clientTracking: false } })
  const base = HttpServer.formatAddress(server.address)
  yield* server.serve(
    Effect.gen(function* () {
      const request = yield* HttpServerRequest.HttpServerRequest
      const path = request.url.split('?')[0] ?? ''
      yield* Ref.update(requests, seen => [...seen, path])

      if (path === '/releases') {
        const release = {
          tag_name: `cli-v${fixtureVersion}`,
          draft: false,
          prerelease: false,
          assets: [
            { name: `notre-${hostTarget}`, browser_download_url: `${base}/download/notre-${hostTarget}` },
            { name: 'SHA256SUMS', browser_download_url: `${base}/download/SHA256SUMS` },
          ],
        }
        return HttpServerResponse.text(JSON.stringify([release]), { contentType: 'application/json' })
      }
      if (path === '/download/SHA256SUMS') return HttpServerResponse.text(`${fixtureDigest}  notre-${hostTarget}\n`)
      return HttpServerResponse.text('not found', { status: 404 })
    }),
  )

  return { apiUrl: `${base}/releases`, requests } satisfies ReleaseFixture
})

const answerAt = (url: string) =>
  Effect.gen(function* () {
    const client = yield* HttpClient.HttpClient
    const response = yield* client.execute(HttpClientRequest.get(url))

    return { status: response.status, body: yield* response.text }
  })

describe('the release fixture a bun-binary check reads', () => {
  it.live('answers a release list naming this machine, a SHA256SUMS over it, and no signature beside them', () =>
    Effect.scoped(
      Effect.gen(function* () {
        const fixture = yield* releaseFixture
        const list = yield* answerAt(fixture.apiUrl)
        assert.strictEqual(list.status, 200)
        const releases: ReadonlyArray<{ tag_name: string; assets: ReadonlyArray<{ name: string }> }> = JSON.parse(list.body)
        assert.deepEqual(
          releases.map(release => release.tag_name),
          [`cli-v${fixtureVersion}`],
        )
        assert.include(releases[0]?.assets.map(asset => asset.name) ?? [], `notre-${hostTarget}`)
        const sums = yield* answerAt(`${fixture.apiUrl.replace(/\/releases$/u, '')}/download/SHA256SUMS`)
        assert.strictEqual(sums.body, `${fixtureDigest}  notre-${hostTarget}\n`)
        const signature = yield* answerAt(`${fixture.apiUrl.replace(/\/releases$/u, '')}/download/SHA256SUMS.sig`)
        assert.strictEqual(signature.status, 404, 'a fixture publishes no signature: the swap reports the release unsigned')
      }),
    ).pipe(Effect.provide(NodeServices.layer), Effect.provide(FetchHttpClient.layer)),
  )
})

/**
 * The shipping contract for this install kind, in the two places a person reads it: the rebuild route
 * (`apps/cli/src/lkg/install-kind.ts`) and the release it would install (`apps/cli/src/lkg/swap.ts`), both printed by
 * `notre update --check`. Neither fetches the asset: a check resolves, and only an apply downloads and renames.
 */
describe('notre update --check from a packaged bun binary', () => {
  it.live.skipIf(!releaseTargets.includes(hostTarget))(
    'names the rebuild route of the compiled install it runs from, and the release it would install, without fetching either',
    () =>
      Effect.scoped(
        Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem
          const path = yield* Path.Path
          const project = yield* path.fromFileUrl(root)
          const scratch = yield* fs.makeTempDirectoryScoped({ prefix: 'notrecode-upgrade-binary-' })
          const home = path.join(scratch, 'home')
          const work = path.join(scratch, 'work')
          yield* fs.makeDirectory(home)
          yield* fs.makeDirectory(work)

          // 1. The release artifact, built by the repository's own build: the Bun bytecode binary a release ships for this
          // platform. `--no-web` skips the UI build (a check reads the install kind, never the UI); the binary is the same.
          const dist = path.join(scratch, 'dist')
          const built = yield* run('node', [path.join(project, 'apps/cli/build.ts'), '--out-dir', dist, '--no-web'], { cwd: project })
          assert.strictEqual(built.exitCode, 0, built.stderr)
          const artifact = path.join(dist, 'notre-bun-bytecode')
          assert.isTrue(yield* fs.exists(artifact), 'the build emitted the Bun bytecode binary (`bun` on PATH builds it)')

          // 2. A disposable install: the binary under a directory of its own, on no PATH and in no checkout, so nothing but
          // the bytes Bun compiled can say how this install is updated.
          const install = path.join(scratch, 'install', 'bin', 'notre')
          yield* fs.makeDirectory(path.dirname(install), { recursive: true })
          yield* fs.copy(artifact, install)
          yield* fs.chmod(install, 0o755)
          const before = yield* digestOf(install)
          const version = (yield* run(install, ['--version'], { cwd: work })).stdout.match(/^notre (\S+)/mu)?.[1] ?? ''

          // 3. What the compiled process answers about itself, against the release fixture and nothing else.
          const fixture = yield* releaseFixture
          const env = {
            HOME: home,
            NOTRECODE_HOME: home,
            NOTRECODE_SHARED_SERVER: 'off',
            NOTRECODE_RELEASE_API: fixture.apiUrl,
            NO_COLOR: '1',
          }
          // A release fixture holds no copy of the release key (`Y15`), so the checksum beside it is unsigned: the
          // explicit opt-in is what a fixture release needs, never what a real one gets by default.
          const checked = yield* run(install, ['update', '--check', '--allow-unsigned'], { cwd: work, env })
          assert.strictEqual(checked.exitCode, 0, checked.stderr)

          const answer = kindOf(checked.stdout)
          assert.strictEqual(answer.kind, 'bun-binary', `a compiled bun notre knows it is one: ${checked.stdout}`)
          assert.strictEqual(answer.evidence, install, 'the evidence is the binary that ran')
          assert.strictEqual(answer.version, version)

          // The rebuild route, as `install-kind.ts` documents it for this kind: a checkout builds `notre-bun-bytecode`, and
          // that artifact is copied over the running binary.
          assert.include(
            checked.stdout,
            [
              'update     node apps/cli/build.ts   # in a NOTREcode checkout; then notre update --from <checkout>/apps/cli/dist',
              `           cp <checkout>/apps/cli/dist/notre-bun-bytecode ${install}`,
            ].join('\n'),
            `a compiled install names its own rebuild: ${checked.stdout}`,
          )

          // The release the binary would install instead: resolved, from this machine's asset, and not downloaded.
          assert.include(checked.stdout, `release    would install notre ${fixtureVersion} · ${hostTarget} · sha256 ${fixtureDigest.slice(0, 12)}…`)
          assert.include(checked.stdout, 'verified   SHA256SUMS · unsigned')
          assert.include(checked.stdout, 'next       `notre update` installs it')

          // Nothing was fetched and nothing replaced: the check read the list and the checksums, the bytes are the same
          // bytes, and the install directory holds the one binary it started with.
          const requested = yield* Ref.get(fixture.requests)
          assert.deepEqual(
            requested.filter(path => path.startsWith(`/download/notre-`)),
            [],
            'a check downloads no asset',
          )
          assert.strictEqual(yield* digestOf(install), before, 'a check replaces nothing')
          assert.deepEqual(yield* fs.readDirectory(path.dirname(install)), ['notre'], 'no .previous, no staged file')

          // 4. The negative control: the Node bundle of the same build, run the same way, in the same directory. It reads
          // `argv[1]` and not a `/$bunfs/` module URL, so the Bun kind assertion above is about the compiled artifact and
          // not about anything the fixture, the flags or the home would answer on their own.
          const wrapper = path.join(dist, 'notre.mjs')
          const fromWrapper = yield* run(globalThis.process.execPath, [wrapper, 'update', '--check', '--allow-unsigned'], { cwd: work, env })
          assert.strictEqual(fromWrapper.exitCode, 0, fromWrapper.stderr)
          const wrapperAnswer = kindOf(fromWrapper.stdout)
          assert.notStrictEqual(wrapperAnswer.kind, 'bun-binary', `a Node bundle is not a compiled binary: ${fromWrapper.stdout}`)
          assert.strictEqual(wrapperAnswer.kind, 'unknown', 'no checkout above it and no `node_modules` in its path')
          assert.notInclude(fromWrapper.stdout, 'update     ', 'an install it cannot place names no update route')
          assert.notInclude(fromWrapper.stdout, 'release    ', 'and resolves no release')
          assert.deepEqual(yield* Ref.get(fixture.requests), requested, 'the negative control reached the fixture not at all')

          // 5. The recording a person reads (`artifacts/update-binary-check.txt`), from these two runs and no others: the
          //   proof command in its header, the output verbatim, and the volatile parts as placeholders. Refreshed with
          //   `NOTRECODE_SCREENSHOTS=1`; a normal run compares, so a change in what `notre` prints turns this red.
          const scrub = (text: string) =>
            text
              .split(install)
              .join('<install>')
              .split(dist)
              .join('<dist>')
              .split(scratch)
              .join('<scratch>')
              .split(version)
              .join('<version>')
              .split(hostTarget)
              .join('<asset>')
          const transcript = [
            '$ <install>/bin/notre update --check --allow-unsigned   # the compiled release binary, against a release fixture on loopback',
            scrub(checked.stdout.trimEnd()),
            '[exit 0]',
            '',
            '$ node <dist>/notre.mjs update --check --allow-unsigned   # the negative control: the Node bundle of the same build',
            scrub(fromWrapper.stdout.trimEnd()),
            '[exit 0]',
            '',
          ].join('\n')
          const recording = path.join(project, 'apps/cli/artifacts/update-binary-check.txt')
          if (globalThis.process.env['NOTRECODE_SCREENSHOTS'] === '1') yield* fs.writeFileString(recording, transcript)
          assert.strictEqual(yield* fs.readFileString(recording), transcript, `refresh ${recording} with NOTRECODE_SCREENSHOTS=1`)
        }),
      ).pipe(Effect.provide(NodeServices.layer)),
    // One rolldown build, one Bun compile of the bytecode binary, then three boots of it.
    300_000,
  )
})
