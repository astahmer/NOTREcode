import * as NodeServices from '@effect/platform-node/NodeServices'
import { assert, describe, it } from '@effect/vitest'
import { contribute } from '@notrecode/kernel/contribution'
import { type Invocation, withInvocation } from '@notrecode/kernel/invocation'
import { definePlugin } from '@notrecode/kernel/plugin'
import { messagesSend, threadsCreate } from '@notrecode/threads/contracts'
import { workspaceRoot } from '@notrecode/tools-core/contracts'
import { Effect, Exit, FileSystem, Layer } from 'effect'
import { HttpServerResponse } from 'effect/http'
import { Dns } from 'effect/net'
import { artifactsPut } from '../src/contracts.ts'
import { alice, artifactsKernel, httpStub, pngBytes, scratch } from './harness.ts'

const failureOf = <A, E>(exit: Exit.Exit<A, E>) => {
  if (Exit.isSuccess(exit)) return assert.fail('expected a failure')
  const error = exit.cause.reasons.find(reason => reason._tag === 'Fail')
  return error?._tag === 'Fail' ? error.error : assert.fail('expected a typed failure')
}

const as = (participant: Invocation['participant']): Invocation => ({ participant, scope: {}, correlationId: `corr-${participant.id}` })
const mcpClient = as({ id: 'mcp:claude', kind: 'mcp' })
const relayDevice = as({ id: 'did:key:z6Mk-phone', kind: 'human' })
const agent = as({ id: 'agent:coder', kind: 'agent', onBehalfOf: alice.participant })

/** `workspace.root` answering `root`, as tools-core or the workspaces plugin would. */
const workspaceAt = (root: string) =>
  definePlugin({
    id: 'test-workspace',
    version: '0.0.0',
    operations: [workspaceRoot],
    setup: Effect.succeed([contribute(workspaceRoot).impl({ name: 'test', strength: 'default', run: () => Effect.succeed({ root }) })]),
  })

describe('path sources', () => {
  it.live('remote callers (MCP, a relay device) may not read paths; the local participant may', () =>
    Effect.gen(function* () {
      const dir = yield* scratch
      const fs = yield* FileSystem.FileSystem
      yield* fs.writeFileString(dir.join('secret.txt'), 'ssh key')
      const kernel = yield* artifactsKernel({ scratch: dir })
      for (const caller of [mcpClient, relayDevice]) {
        const refused = failureOf(yield* Effect.exit(kernel.invoke(artifactsPut, { path: 'secret.txt' }).pipe(withInvocation(caller))))
        assert(refused._tag === 'ArtifactRejected')
        assert.strictEqual(refused.reason, 'blocked-path')
        assert.include(refused.hint, 'allowRemotePaths')
        const bytesStillWork = yield* kernel.invoke(artifactsPut, { text: 'fine' }).pipe(withInvocation(caller))
        assert.strictEqual(bytesStillWork.size, 4)
      }
      const own = yield* kernel.invoke(artifactsPut, { path: 'secret.txt' }).pipe(withInvocation(alice))
      assert.strictEqual(own.name, 'secret.txt')
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  )

  it.live('messages.send attachments carry the same refusal for a remote caller', () =>
    Effect.gen(function* () {
      const dir = yield* scratch
      const fs = yield* FileSystem.FileSystem
      yield* fs.writeFileString(dir.join('secret.txt'), 'ssh key')
      const kernel = yield* artifactsKernel({ scratch: dir })
      const thread = yield* kernel.invoke(threadsCreate, { title: 'remote' }).pipe(withInvocation(alice))
      const refused = failureOf(
        yield* Effect.exit(
          kernel.invoke(messagesSend, { thread: thread.id, parts: [], attachments: [{ path: dir.join('secret.txt') }] }).pipe(withInvocation(mcpClient)),
        ),
      )
      assert(refused._tag === 'MessageAttachmentFailed')
      assert.include(refused.message, 'may not read files')
      assert.include(refused.hint, 'allowRemotePaths')
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  )

  it.live('allowRemotePaths opts remote callers in, limited to the workspace root like agents', () =>
    Effect.gen(function* () {
      const dir = yield* scratch
      const fs = yield* FileSystem.FileSystem
      const workspace = dir.join('ws')
      yield* fs.makeDirectory(workspace)
      yield* fs.writeFileString(dir.join('ws', 'notes.txt'), 'shared')
      yield* fs.writeFileString(dir.join('secret.txt'), 'ssh key')
      const kernel = yield* artifactsKernel({ scratch: dir, artifacts: { allowRemotePaths: true }, providers: [workspaceAt(workspace)] })
      const stored = yield* kernel.invoke(artifactsPut, { path: 'notes.txt' }).pipe(withInvocation(mcpClient))
      assert.strictEqual(stored.name, 'notes.txt')
      for (const path of ['../secret.txt', dir.join('secret.txt')]) {
        const refused = failureOf(yield* Effect.exit(kernel.invoke(artifactsPut, { path }).pipe(withInvocation(mcpClient))))
        assert(refused._tag === 'ArtifactRejected', path)
        assert.strictEqual(refused.reason, 'blocked-path', path)
        assert.include(refused.message, 'outside the workspace', path)
      }
      assert.strictEqual(
        (yield* kernel.invoke(artifactsPut, { path: dir.join('secret.txt') }).pipe(withInvocation(alice))).name,
        'secret.txt',
        'the local participant still may',
      )
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  )

  it.live('an agent reads inside its workspace only: no `..`, foreign absolute paths or symbolic links out', () =>
    Effect.gen(function* () {
      const dir = yield* scratch
      const fs = yield* FileSystem.FileSystem
      const workspace = dir.join('ws')
      yield* fs.makeDirectory(workspace)
      yield* fs.writeFileString(dir.join('ws', 'shot.txt'), 'inside')
      yield* fs.writeFileString(dir.join('outside.txt'), 'outside')
      yield* fs.symlink(dir.join('outside.txt'), dir.join('ws', 'link.txt'))
      const kernel = yield* artifactsKernel({ scratch: dir, providers: [workspaceAt(workspace)] })
      const inside = yield* kernel.invoke(artifactsPut, { path: 'shot.txt' }).pipe(withInvocation(agent))
      assert.deepInclude(inside, { name: 'shot.txt', size: 6 })
      for (const path of ['../outside.txt', dir.join('outside.txt'), 'link.txt']) {
        const refused = failureOf(yield* Effect.exit(kernel.invoke(artifactsPut, { path }).pipe(withInvocation(agent))))
        assert(refused._tag === 'ArtifactRejected', path)
        assert.strictEqual(refused.reason, 'blocked-path', path)
        assert.include(refused.message, 'outside the workspace', path)
      }
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  )

  it.live('an agent without a workspace.root in the generation is refused with a hint', () =>
    Effect.gen(function* () {
      const dir = yield* scratch
      const fs = yield* FileSystem.FileSystem
      yield* fs.writeFileString(dir.join('notes.txt'), 'x')
      const kernel = yield* artifactsKernel({ scratch: dir })
      const refused = failureOf(yield* Effect.exit(kernel.invoke(artifactsPut, { path: 'notes.txt' }).pipe(withInvocation(agent))))
      assert(refused._tag === 'ArtifactRejected')
      assert.strictEqual(refused.reason, 'blocked-path')
      assert.include(refused.hint, 'tools-core')
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  )
})

describe('url sources', () => {
  it.live('a host name that resolves to a private address is refused before any request', () =>
    Effect.gen(function* () {
      const dir = yield* scratch
      const dns = Layer.orDie(Dns.layerStatic({ hosts: { 'intranet.test': ['10.1.2.3'], 'metadata.test': ['169.254.169.254'] } }))
      const kernel = yield* artifactsKernel({ scratch: dir, artifacts: { dns, fetchTimeoutSeconds: 1 } })
      for (const host of ['intranet.test', 'metadata.test']) {
        const refused = failureOf(yield* Effect.exit(kernel.invoke(artifactsPut, { url: `http://${host}/x.png` })))
        assert(refused._tag === 'ArtifactRejected', host)
        assert.strictEqual(refused.reason, 'blocked-url', host)
        assert.include(refused.message, 'resolves to', host)
        assert.include(refused.hint, 'allowHosts', host)
      }
    }).pipe(withInvocation(alice), Effect.scoped, Effect.provide(NodeServices.layer)),
  )

  it.live('without a DNS service, an address the host could not validate is refused before any request', () =>
    Effect.gen(function* () {
      const dir = yield* scratch
      // No `dns` option and no `Dns.Dns` in the context: the guard cannot resolve `example.com`, so it refuses it.
      const kernel = yield* artifactsKernel({ scratch: dir, artifacts: { fetchTimeoutSeconds: 1 } })
      const refused = failureOf(yield* Effect.exit(kernel.invoke(artifactsPut, { url: 'http://example.com/x.png' })))
      assert(refused._tag === 'ArtifactRejected')
      assert.strictEqual(refused.reason, 'blocked-url')
      assert.include(refused.message, 'DNS validation is unavailable')
      assert.include(refused.hint, 'explicitly allow this network name')
      // A literal address needs no resolution, so it still reaches the address rules instead of the DNS refusal.
      const literal = failureOf(yield* Effect.exit(kernel.invoke(artifactsPut, { url: 'http://169.254.169.254/latest/meta-data/' })))
      assert(literal._tag === 'ArtifactRejected')
      assert.strictEqual(literal.reason, 'blocked-url')
      assert.include(literal.message, '169.254.169.254')
    }).pipe(withInvocation(alice), Effect.scoped, Effect.provide(NodeServices.layer)),
  )

  it.live('an explicitly allowlisted hostname is fetched without DNS, so a listed host needs no resolver', () =>
    Effect.gen(function* () {
      const dir = yield* scratch
      const server = yield* httpStub(() => Effect.succeed(HttpServerResponse.uint8Array(pngBytes(), { contentType: 'image/png' })))
      const host = new URL(server.baseUrl).hostname
      const kernel = yield* artifactsKernel({ scratch: dir, artifacts: { allowHosts: [host], fetchTimeoutSeconds: 1 } })
      const stored = yield* kernel.invoke(artifactsPut, { url: `${server.baseUrl}/shots/dot.png` })
      assert.deepInclude(stored, { name: 'dot.png', mediaType: 'image/png' })
    }).pipe(withInvocation(alice), Effect.scoped, Effect.provide(NodeServices.layer)),
  )

  it.live('every redirect hop passes the guard: an allowed host may not bounce the fetch to a private one', () =>
    Effect.gen(function* () {
      const dir = yield* scratch
      const server = yield* httpStub(request =>
        Effect.succeed(
          request.url.startsWith('/to-metadata')
            ? HttpServerResponse.empty({ status: 302, headers: { location: 'http://169.254.169.254/latest/meta-data/' } })
            : request.url.startsWith('/to-local')
              ? HttpServerResponse.empty({ status: 302, headers: { location: '/shots/dot.png' } })
              : request.url.startsWith('/loop')
                ? HttpServerResponse.empty({ status: 302, headers: { location: '/loop' } })
                : HttpServerResponse.uint8Array(pngBytes(), { contentType: 'image/png' }),
        ),
      )
      const host = new URL(server.baseUrl).hostname
      const kernel = yield* artifactsKernel({ scratch: dir, artifacts: { allowHosts: [host], maxRedirects: 2, fetchTimeoutSeconds: 1 } })
      const bounced = failureOf(yield* Effect.exit(kernel.invoke(artifactsPut, { url: `${server.baseUrl}/to-metadata` })))
      assert(bounced._tag === 'ArtifactRejected')
      assert.strictEqual(bounced.reason, 'blocked-url')
      assert.include(bounced.message, '169.254.169.254')
      const followed = yield* kernel.invoke(artifactsPut, { url: `${server.baseUrl}/to-local` })
      assert.deepInclude(followed, { name: 'dot.png', mediaType: 'image/png', size: 70 })
      const looping = failureOf(yield* Effect.exit(kernel.invoke(artifactsPut, { url: `${server.baseUrl}/loop` })))
      assert(looping._tag === 'ArtifactRejected')
      assert.include(looping.message, 'redirected more than 2 times')
      assert.lengthOf(
        server.received.filter(request => request.url.startsWith('/loop')),
        3,
        'the first request and two redirects, then it stops',
      )
    }).pipe(withInvocation(alice), Effect.scoped, Effect.provide(NodeServices.layer)),
  )
})
