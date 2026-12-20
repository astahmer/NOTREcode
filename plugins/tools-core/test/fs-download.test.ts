import { assert, describe, it } from '@effect/vitest'
import { CallerGrant, withInvocation } from '@notrecode/kernel/invocation'
import { definePlugin } from '@notrecode/kernel/plugin'
import { httpStreams, httpStreamsBase } from '@notrecode/runtime-contracts/http-streams'
import { Clock, Effect, Stream } from 'effect'
import { TestClock } from 'effect/testing'
import { FsDownloadExpired, fsDownload, fsDownloadBytes, FsPathRefused, NotAFile } from '../src/contracts.ts'
import { alice, workspace } from './harness.ts'

/**
 * Download a file to the browser (VS Code's explorer Download…, GitHub's Download raw file): `fs.download` hands the
 * page a short-lived link, and `fs.downloadBytes` streams the file behind it to the HTTP route that serves the link.
 * The workspace follows the file tools' read rules, any other path `fs.open`'s owner-only ones.
 */

/** Bytes no text decoder would keep: an archive's header, then enough to cross more than one read chunk. */
const archive = (size: number) => Uint8Array.from({ length: size }, (_, index) => (index < 4 ? [0x50, 0x4b, 0x03, 0x04][index]! : (index * 31) % 256))

const ticketOf = (url: string) => new URL(url, 'http://notre.test').searchParams.get('ticket') ?? ''

const bytesOf = (chunks: ReadonlyArray<Uint8Array>) => {
  const all = new Uint8Array(chunks.reduce((total, chunk) => total + chunk.length, 0))
  let at = 0
  for (const chunk of chunks) {
    all.set(chunk, at)
    at += chunk.length
  }
  return all
}

describe('fs.download', () => {
  it.live('links a workspace archive under its own name and streams its exact bytes, whatever their size', () =>
    Effect.gen(function* () {
      const { kernel, fs, path, root } = yield* workspace({})
      const content = archive(200_000)
      yield* fs.makeDirectory(path.join(root, 'dist'), { recursive: true })
      yield* fs.writeFile(path.join(root, 'dist', 'site export.zip'), content)
      const link = yield* kernel.invoke(fsDownload, { path: 'dist/site export.zip' })
      assert.deepStrictEqual(
        { name: link.name, bytes: link.bytes, path: link.path },
        { name: 'site export.zip', bytes: 200_000, path: yield* fs.realPath(path.join(root, 'dist', 'site export.zip')) },
      )
      assert.match(link.url, /^\/plugins\/tools-core\/download\/site%20export\.zip\?ticket=[0-9a-f]{64}$/u)
      const chunks = yield* kernel.stream(fsDownloadBytes, { ticket: ticketOf(link.url) }).pipe(Stream.runCollect)
      assert.isAbove(chunks.length, 1)
      assert.deepStrictEqual(bytesOf(chunks), content)
    }),
  )

  it.live('links a file outside the workspace by its absolute or ~ path, for the owner', () =>
    Effect.gen(function* () {
      const { fs, path } = yield* workspace({})
      const home = yield* fs.makeTempDirectoryScoped({ prefix: 'tools-core-home-' })
      yield* fs.makeDirectory(path.join(home, 'Downloads'), { recursive: true })
      yield* fs.writeFile(path.join(home, 'Downloads', 'build.tar.gz'), archive(10))
      const { kernel } = yield* workspace({ tools: { home } })
      const absolute = yield* kernel.invoke(fsDownload, { path: path.join(home, 'Downloads', 'build.tar.gz') })
      const tilde = yield* kernel.invoke(fsDownload, { path: '~/Downloads/build.tar.gz' })
      assert.deepStrictEqual([absolute.name, tilde.name, tilde.bytes], ['build.tar.gz', 'build.tar.gz', 10])
      assert.notStrictEqual(ticketOf(absolute.url), ticketOf(tilde.url))
      const chunks = yield* kernel.stream(fsDownloadBytes, { ticket: ticketOf(tilde.url) }).pipe(Stream.runCollect)
      assert.deepStrictEqual(bytesOf(chunks), archive(10))
    }),
  )

  it.live('refuses a folder, a .env file, a hidden folder at the top of home, and a stranger outside the workspace', () =>
    Effect.gen(function* () {
      const { fs, path } = yield* workspace({})
      const home = yield* fs.makeTempDirectoryScoped({ prefix: 'tools-core-home-' })
      yield* fs.makeDirectory(path.join(home, '.ssh'), { recursive: true })
      yield* fs.writeFileString(path.join(home, '.ssh', 'id_ed25519'), 'PRIVATE KEY\n')
      yield* fs.writeFileString(path.join(home, 'notes.txt'), 'hello\n')
      const { kernel } = yield* workspace({ tools: { home }, files: { '.env': 'TOKEN=hunter2\n', 'src/a.ts': 'export {}\n' } })
      const folder = yield* Effect.flip(kernel.invoke(fsDownload, { path: 'src' }))
      assert.instanceOf(folder, NotAFile)
      const dotenv = yield* Effect.flip(kernel.invoke(fsDownload, { path: '.env' }))
      assert.instanceOf(dotenv, FsPathRefused)
      assert.strictEqual(dotenv.reason, 'secret')
      const hidden = yield* Effect.flip(kernel.invoke(fsDownload, { path: '~/.ssh/id_ed25519' }))
      assert.instanceOf(hidden, FsPathRefused)
      assert.strictEqual(hidden.reason, 'secret')
      const stranger = yield* Effect.flip(
        kernel.invoke(fsDownload, { path: path.join(home, 'notes.txt') }).pipe(withInvocation(alice), Effect.provideService(CallerGrant, new Set())),
      )
      assert.instanceOf(stranger, FsPathRefused)
      assert.strictEqual(stranger.reason, 'not-owner')
    }),
  )

  it.live('opens nothing for a ticket this server never handed out', () =>
    Effect.gen(function* () {
      const { kernel } = yield* workspace({})
      const refused = yield* Effect.flip(kernel.stream(fsDownloadBytes, { ticket: '0'.repeat(64) }).pipe(Stream.runDrain))
      assert.instanceOf(refused, FsDownloadExpired)
    }),
  )

  it.effect('closes a link once its few minutes are over', () =>
    Effect.gen(function* () {
      const { kernel } = yield* workspace({ files: { 'out.zip': 'PK' } })
      const madeAt = yield* Clock.currentTimeMillis
      const link = yield* kernel.invoke(fsDownload, { path: 'out.zip' })
      assert.strictEqual(link.expiresAt - madeAt, 5 * 60_000)
      yield* TestClock.adjust('4 minutes')
      const early = yield* kernel.stream(fsDownloadBytes, { ticket: ticketOf(link.url) }).pipe(Stream.runCollect)
      assert.deepStrictEqual(bytesOf(early), new TextEncoder().encode('PK'))
      yield* TestClock.adjust('2 minutes')
      const late = yield* Effect.flip(kernel.stream(fsDownloadBytes, { ticket: ticketOf(link.url) }).pipe(Stream.runDrain))
      assert.instanceOf(late, FsDownloadExpired)
    }),
  )

  it.live('declares the route a browser opens: plugin-link, bytes, the ticket from the query', () =>
    Effect.gen(function* () {
      const routes = definePlugin({ id: 'http-routes', version: '1', operations: [httpStreams], setup: Effect.succeed([httpStreamsBase]) })
      const { kernel } = yield* workspace({ plugins: [routes] })
      const declared = (yield* kernel.invoke(httpStreams, {})).find(stream => stream.plugin === 'tools-core' && stream.path === 'download')
      assert.deepStrictEqual(declared === undefined ? undefined : { ...declared, description: '' }, {
        plugin: 'tools-core',
        path: 'download',
        operation: 'fs.downloadBytes',
        description: '',
        authorization: 'plugin-link',
        query: ['ticket'],
        contentType: { default: 'application/octet-stream' },
        statuses: { FsDownloadExpired: 410, FileNotFound: 404 },
      })
    }),
  )
})
