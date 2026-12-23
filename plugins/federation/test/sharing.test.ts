import { assert, describe, it } from '@effect/vitest'
import { joinWorker, workerPlatformLayer } from '@notrecode/fleet'
import { runsGet, runsPlugin } from '@notrecode/runs'
import { messagesList, messagesSend, threadsCreate } from '@notrecode/threads/contracts'
import { SqlitePlatform } from '@notrecode/storage-sqlite'
import { Clock, ConfigProvider, Deferred, Effect, FileSystem, Path, Schema } from 'effect'
import { SqlClient } from 'effect/sql'
import {
  agentsRemoteDescribe,
  capabilitiesAccept,
  capabilitiesGrant,
  federationSpread,
  peersDiscover,
  redactionPreview,
  sharesAudit,
  sharesList,
  sharesRevoke,
  workersRemoteDescribe,
  workersRemoteRun,
  workersShare,
} from '../src/contracts.ts'
import type { FederationOptions } from '../src/plugin.ts'
import { nodeFederationLayer } from '../src/platform.ts'
import { ResourceIds } from '../src/resources.ts'
import { as, startInstallation, text } from './harness.ts'
import { hostedTestFleetPlugin } from '@notrecode/fleet/testing'

const okFile = { path: 'ok.mjs', text: "console.log('ok')\n" }

const Enrollment = Schema.Struct({ url: Schema.String, token: Schema.String })

const plantedKey = `sk-ant-api03-${'Q'.repeat(24)}planted`
const plantedToken = `ghp_${'Z'.repeat(30)}`
const plantedEnv = 'hunter2-planted-env-value'

/** Every byte of an installation's sqlite file and its WAL, so a test can prove a value never landed there. */
const databaseText = (file: string) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem
    const decoder = new TextDecoder('latin1')
    const parts = yield* Effect.forEach([file, `${file}-wal`], candidate =>
      Effect.flatMap(fs.exists(candidate), exists => (exists ? Effect.map(fs.readFile(candidate), bytes => decoder.decode(bytes)) : Effect.succeed(''))),
    )

    return parts.join('')
  })

const start = (
  name: string,
  options: { readonly federation?: FederationOptions; readonly plugins?: Parameters<typeof startInstallation>[0]['plugins'] } = {},
) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem
    const path = yield* Path.Path
    const directory = yield* fs.makeTempDirectoryScoped({ prefix: `notre-share-${name}-` })
    const databasePath = path.join(directory, `${name}.sqlite`)
    const installation = yield* startInstallation({ databasePath, federation: options.federation, plugins: options.plugins })

    return { ...installation, directory }
  })

/** An installation whose fleet coordinator has one in-process worker connected (real WebSocket, real child processes). */
const startWithWorker = (name: string, workerId: string) =>
  Effect.gen(function* () {
    const installation = yield* start(name, { plugins: [runsPlugin(), hostedTestFleetPlugin({ listen: { host: '127.0.0.1', port: 0 } })] })
    const path = yield* Path.Path
    const enrolled = yield* installation.kernel.invokeEncoded('fleet.enroll', {}).pipe(Effect.flatMap(Schema.decodeUnknownEffect(Enrollment)))
    const joined = yield* Deferred.make<void>()
    yield* Effect.forkScoped(
      joinWorker(
        { url: enrolled.url, token: enrolled.token, workerId, home: path.join(installation.directory, workerId), slots: 1 },
        { onJoined: Deferred.succeed(joined, undefined) },
      ).pipe(Effect.provide(workerPlatformLayer)),
    )
    yield* Deferred.await(joined)

    return installation
  })

describe('federation sharing: agents and workers across installations, discovery, redaction', () => {
  it.live('grants are checked against peers.operations: a thread grant cannot name hosting.export, an agent grant cannot name messages.send', () =>
    Effect.gen(function* () {
      const a = yield* start('a')
      const thread = yield* a.kernel.invoke(threadsCreate, { title: 'allowlist' })
      const resource = ResourceIds.of({ owner: a.did, thread: thread.id })
      const refused = yield* Effect.flip(a.kernel.invoke(capabilitiesGrant, { resource, grantee: a.did, operations: ['hosting.export'], ttlMs: 60_000 }))
      assert.strictEqual(refused._tag, 'InvalidRecord')
      const agent = ResourceIds.of({ owner: a.did, kind: 'agent', id: 'reviewer' })
      const wrongKind = yield* Effect.flip(
        a.kernel.invoke(capabilitiesGrant, { resource: agent, grantee: a.did, operations: ['messages.send'], ttlMs: 60_000 }),
      )
      assert.strictEqual(wrongKind._tag, 'InvalidRecord')
    }).pipe(Effect.scoped, Effect.provide(nodeFederationLayer)),
  )

  it.live('discovery: B lists what A shares with bob by url and accepts it in one call; a stranger sees nothing', () =>
    Effect.gen(function* () {
      const a = yield* start('a')
      const b = yield* start('b')
      const bob = yield* b.participant('bob')
      const eve = yield* b.participant('eve')
      const thread = yield* a.kernel.invoke(threadsCreate, { title: 'discoverable' })
      const resource = ResourceIds.of({ owner: a.did, thread: thread.id })
      yield* a.kernel.invoke(capabilitiesGrant, { resource, grantee: bob.id, operations: ['messages.send', 'messages.list'], ttlMs: 60_000 })

      const found = yield* b.kernel.invoke(peersDiscover, { url: a.url, accept: true }).pipe(as(bob))
      assert.strictEqual(found.installation, a.did)
      assert.deepStrictEqual(
        found.offers.map(offer => [offer.kind, offer.resource]),
        [['thread', resource]],
      )
      assert.strictEqual(found.accepted, 1)
      const sent = yield* b.kernel.invoke(messagesSend, { thread: resource, parts: [text('found you')] }).pipe(as(bob))
      assert.strictEqual(sent.seq, 1)

      const stranger = yield* b.kernel.invoke(peersDiscover, { url: a.url }).pipe(as(eve))
      assert.deepStrictEqual(stranger.offers, [])
    }).pipe(Effect.scoped, Effect.provide(nodeFederationLayer)),
  )

  it.live('redaction: a planted key, token, env value and home path never cross in either direction; with redaction off they do', () =>
    Effect.gen(function* () {
      const env = ConfigProvider.layer(ConfigProvider.fromEnv({ env: { HOME: '/Users/planted-home', PLANTED_SECRET: plantedEnv } }))
      const redaction: FederationOptions = { redaction: { extraRules: [{ _tag: 'Env', names: ['PLANTED_SECRET'] }] } }
      const a = yield* start('a', { federation: redaction }).pipe(Effect.provide(env))
      const b = yield* start('b', { federation: redaction }).pipe(Effect.provide(env))
      const leaky = yield* start('leaky', { federation: { redaction: { enabled: false } } })
      const alice = yield* a.participant('alice')
      const bob = yield* b.participant('bob')
      const thread = yield* a.kernel.invoke(threadsCreate, { title: 'secrets' })
      const resource = ResourceIds.of({ owner: a.did, thread: thread.id })
      const grant = (grantee: string) =>
        a.kernel.invoke(capabilitiesGrant, { resource, grantee, operations: ['messages.send', 'messages.list'], ttlMs: 60_000 })
      yield* b.kernel.invoke(capabilitiesAccept, yield* grant(bob.id))
      const carol = yield* leaky.participant('carol')
      yield* leaky.kernel.invoke(capabilitiesAccept, yield* grant(carol.id))

      // A's own thread holds secrets; what leaves A for B is redacted.
      const planted = `key ${plantedKey} env ${plantedEnv} at /Users/planted-home/project/notes.md`
      yield* a.kernel.invoke(messagesSend, { thread: resource, parts: [text(planted)] }).pipe(as(alice))
      const seen = yield* b.kernel.invoke(messagesList, { thread: resource }).pipe(as(bob))
      const seenText = JSON.stringify(seen)
      assert.notInclude(seenText, plantedKey)
      assert.notInclude(seenText, plantedEnv)
      assert.notInclude(seenText, '/Users/planted-home')
      assert.include(seenText, '[redacted:anthropic-key]')
      assert.include(seenText, '~/project/notes.md')

      // What leaves B for A is redacted before it is signed: A's file never holds B's token.
      yield* b.kernel.invoke(messagesSend, { thread: resource, parts: [text(`deploy with ${plantedToken}`)] }).pipe(as(bob))
      assert.notInclude(yield* databaseText(a.databasePath), plantedToken)
      assert.notInclude(yield* databaseText(b.databasePath), plantedToken)

      // The same exchange from an installation that turned redaction off: the token crosses. The check above can fail.
      yield* leaky.kernel.invoke(messagesSend, { thread: resource, parts: [text(`leak ${plantedToken}`)] }).pipe(as(carol))
      assert.include(yield* databaseText(a.databasePath), plantedToken)

      // A failure answer leaves A through the same rules: A's error names the (secret-shaped) agent the leaky peer asked for.
      const secretAgent = ResourceIds.of({ owner: a.did, kind: 'agent', id: plantedKey })
      yield* leaky.kernel.invoke(
        capabilitiesAccept,
        yield* a.kernel.invoke(capabilitiesGrant, {
          resource: secretAgent,
          grantee: carol.id,
          operations: ['federation.agents.remote.describe'],
          ttlMs: 60_000,
        }),
      )
      const failed = yield* Effect.flip(leaky.kernel.invoke(agentsRemoteDescribe, { agent: secretAgent }).pipe(as(carol)))
      assert.notInclude(JSON.stringify(failed), plantedKey)
      assert.include(JSON.stringify(failed), '[redacted:anthropic-key]')

      const preview = yield* a.kernel.invoke(redactionPreview, { text: `token ${plantedToken}` })
      assert.strictEqual(preview.text, 'token [redacted:github-token]')
      assert.deepStrictEqual(preview.rules, ['secrets:github-token'])
    }).pipe(Effect.scoped, Effect.provide(nodeFederationLayer)),
  )

  it.live(
    'workers.share: B and C each share a fleet worker with alice on A; A dispatches to both, then edits on A and tests on B and C as one durable run; revoke cuts A off and the audit shows it',
    () =>
      Effect.gen(function* () {
        const a = yield* start('a', { plugins: [runsPlugin()] })
        const b = yield* startWithWorker('b', 'b-worker')
        const c = yield* startWithWorker('c', 'c-worker')
        const alice = yield* a.participant('alice')

        const sharedB = yield* b.kernel.invoke(workersShare, { worker: 'b-worker', with: alice.id, scope: 'invoke' })
        yield* c.kernel.invoke(workersShare, { worker: 'c-worker', with: alice.id, scope: 'invoke' })
        const missing = yield* Effect.flip(b.kernel.invoke(workersShare, { worker: 'nope', with: alice.id, scope: 'invoke' }))
        assert.strictEqual(missing._tag, 'ShareTargetMissing')

        const fromB = yield* a.kernel.invoke(peersDiscover, { url: b.url, kind: 'worker', accept: true }).pipe(as(alice))
        const fromC = yield* a.kernel.invoke(peersDiscover, { url: c.url, kind: 'worker', accept: true }).pipe(as(alice))
        const workerB = fromB.offers[0]?.resource ?? ''
        const workerC = fromC.offers[0]?.resource ?? ''
        assert.strictEqual(workerB, sharedB.resource)

        const described = yield* a.kernel.invoke(workersRemoteDescribe, { worker: workerB }).pipe(as(alice))
        assert.strictEqual(described.worker, 'b-worker')

        const node = process.execPath
        const ran = yield* a.kernel
          .invoke(workersRemoteRun, {
            worker: workerB,
            command: `${node} hello.mjs`,
            files: [{ path: 'hello.mjs', text: "console.log('hello from ' + process.argv[1].split('/').at(-1))" }],
          })
          .pipe(as(alice))
        assert.strictEqual(ran.exitCode, 0)
        assert.strictEqual(ran.ranOn, 'b-worker')
        assert.include(ran.stdout, 'hello from hello.mjs')

        // VT2: one durable run on A edits A's workspace, then B and C test the edited files; results join in its output.
        const fs = yield* FileSystem.FileSystem
        const path = yield* Path.Path
        const workspace = path.join(a.directory, 'workspace')
        yield* fs.makeDirectory(workspace, { recursive: true })
        yield* fs.writeFileString(path.join(workspace, 'value.mjs'), 'export const value = 1\n')
        yield* fs.writeFileString(
          path.join(workspace, 'value.test.mjs'),
          "import { value } from './value.mjs'\nif (value !== 42) { console.log('expected 42, got ' + value); process.exit(1) }\nconsole.log('ok 42')\n",
        )
        const spread = yield* a.kernel
          .invoke(federationSpread, {
            workspace,
            edits: [{ path: 'value.mjs', text: 'export const value = 42\n' }],
            command: `${node} value.test.mjs`,
            workers: [workerB, workerC],
          })
          .pipe(as(alice))
        assert.strictEqual(spread.state, 'completed')
        assert.isTrue(spread.output?.passed)
        assert.deepStrictEqual(spread.output?.edited, ['value.mjs'])
        assert.deepStrictEqual(
          spread.output?.results.map(result => [result.worker, result.exitCode, result.ranOn, result.stdout.trim()]),
          [
            [workerB, 0, 'b-worker', 'ok 42'],
            [workerC, 0, 'c-worker', 'ok 42'],
          ],
        )
        const detail = yield* a.kernel.invoke(runsGet, { runId: spread.runId })
        assert.strictEqual(detail.kind, 'federation.spread')
        assert.deepStrictEqual(detail.activities.map(each => each.name).sort(), ['edit', 'test:0', 'test:1'])

        // Revocation on the owner: A's next dispatch to B's worker is refused, C's still runs; B's audit shows both outcomes.
        yield* b.kernel.invoke(sharesRevoke, { capabilityId: sharedB.capabilityId, confirm: true })
        const refused = yield* Effect.flip(a.kernel.invoke(workersRemoteRun, { worker: workerB, command: `${node} ok.mjs`, files: [okFile] }).pipe(as(alice)))
        assert.strictEqual(refused._tag, 'OperationDenied')
        const stillC = yield* a.kernel.invoke(workersRemoteRun, { worker: workerC, command: `${node} ok.mjs`, files: [okFile] }).pipe(as(alice))
        assert.strictEqual(stillC.exitCode, 0)
        const listed = yield* b.kernel.invoke(sharesList, {})
        assert.deepStrictEqual(
          listed.map(share => [share.kind, share.name, share.revoked]),
          [['worker', 'b-worker', true]],
        )
        const audit = yield* b.kernel.invoke(sharesAudit, { resource: workerB })
        const outcomes = audit.map(entry => `${entry.outcome}:${entry.operation}`)
        assert.include(outcomes, 'granted:capabilities.grant')
        assert.include(outcomes, 'allowed:workers.remote.run')
        assert.include(outcomes, 'revoked:capabilities.revoke')
        assert.strictEqual(outcomes[0], 'denied:workers.remote.run', 'the refused call is the newest entry')
      }).pipe(Effect.scoped, Effect.provide(nodeFederationLayer)),
    // Three installations, two fleet coordinators with a WebSocket worker each, and six short node processes.
    20_000,
  )

  it.live(
    'a share id works by any unique prefix of at least 8 characters, and a short or shared one is refused with its candidates',
    () =>
      Effect.gen(function* () {
        const owner = yield* start('prefix')
        const resource = `notre://${owner.did.replace(/^did:key:/u, '')}/worker/seeded`
        const at = yield* Clock.currentTimeMillis
        const firstId = 'aaaaaaaa-1111-4111-8111-111111111111'
        const secondId = 'aaaaaaaa-2222-4222-8222-222222222222'
        const signed = (id: string) =>
          JSON.stringify({
            capability: { id, resource, issuer: owner.did, grantee: owner.did, operations: ['workers.remote.run'], expiresAt: at + 60_000 },
            signature: 'seeded',
          })
        // Two random uuids practically never share eight characters, so the shared prefix is seeded; revocation never verifies a signature.
        yield* Effect.scoped(
          Effect.gen(function* () {
            const sql = yield* SqlClient.SqlClient
            yield* sql`INSERT INTO issued_capabilities (id, resource, grantee, operations, granted_at, expires_at, signed)
              VALUES (${firstId}, ${resource}, ${owner.did}, ${JSON.stringify(['workers.remote.run'])}, ${at}, ${at + 60_000}, ${signed(firstId)})`
            yield* sql`INSERT INTO issued_capabilities (id, resource, grantee, operations, granted_at, expires_at, signed)
              VALUES (${secondId}, ${resource}, ${owner.did}, ${JSON.stringify(['workers.remote.run'])}, ${at}, ${at + 60_000}, ${signed(secondId)})`
          }).pipe(Effect.provide(SqlitePlatform.node({ filename: owner.databasePath }))),
        )

        const short = yield* Effect.flip(owner.kernel.invoke(sharesRevoke, { capabilityId: 'aaaa', confirm: true }))
        assert.strictEqual(short._tag, 'CapabilityIdInvalid')
        if (short._tag === 'CapabilityIdInvalid') {
          assert.strictEqual(short.reason, 'too-short')
          assert.deepStrictEqual([...short.matches], [])
          assert.include(short.hint, 'at least the first 8 characters')
        }

        const ambiguous = yield* Effect.flip(owner.kernel.invoke(sharesRevoke, { capabilityId: 'aaaaaaaa', confirm: true }))
        assert.strictEqual(ambiguous._tag, 'CapabilityIdInvalid')
        if (ambiguous._tag === 'CapabilityIdInvalid') {
          assert.strictEqual(ambiguous.reason, 'ambiguous')
          assert.deepStrictEqual([...ambiguous.matches].sort(), [firstId, secondId].sort(), 'the refusal names every candidate')
          assert.include(ambiguous.hint, firstId)
          assert.include(ambiguous.hint, secondId)
        }

        const revoked = yield* owner.kernel.invoke(sharesRevoke, { capabilityId: 'aaaaaaaa-2', confirm: true })
        assert.strictEqual(revoked.capabilityId, secondId)
        assert.strictEqual(revoked.revoked, true)
        assert.strictEqual(
          (yield* owner.kernel.invoke(sharesRevoke, { capabilityId: firstId, confirm: true })).capabilityId,
          firstId,
          'the full id still works',
        )

        const missing = yield* Effect.flip(owner.kernel.invoke(sharesRevoke, { capabilityId: 'deadbeef', confirm: true }))
        assert.strictEqual(missing._tag, 'UnknownResource')
      }).pipe(Effect.scoped, Effect.provide(nodeFederationLayer)),
    // One installation (key, loopback server, sqlite) plus a second sqlite connection to seed the two grants.
    20_000,
  )
})
