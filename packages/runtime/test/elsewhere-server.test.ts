import { ConfigStore } from '@notrecode/runtime-contracts/services'
import * as NodeServices from '@effect/platform-node/NodeServices'
import { assert, describe, it } from '@effect/vitest'
import { contribute } from '@notrecode/kernel/contribution'
import { makeKernel } from '@notrecode/kernel/kernel'
import { Kernel } from '@notrecode/kernel/kernel-service'
import { defineOperation } from '@notrecode/kernel/operation'
import { definePlugin } from '@notrecode/kernel/plugin'
import { makeNodeHttpServer } from '@notrecode/transport'
import { ConfigProvider, Deferred, Effect, Exit, FileSystem, Layer, Option, Path, Schema, Scope } from 'effect'
import { HttpServer, HttpServerRequest, HttpServerResponse } from 'effect/http'
import { sqliteConfigStore } from '../src/config-store-sqlite.ts'
import { elsewhereProbeJobs, normalizeEndpoint } from '@notrecode/runs/elsewhere-server'
import { Secrets, layerEnvSecrets } from '../src/secrets.ts'
import { SqlitePlatform } from '@notrecode/storage-sqlite'
import { type ElsewhereProbe, type ElsewhereProbeJob } from '@notrecode/runs/contracts'

/**
 * One endpoint, as a real socket: what it answered and what reached it. A redirect destination is its own server here,
 * so "the probe never followed" is the destination's own request log staying empty.
 */
interface EndpointPeer {
  readonly url: string
  readonly seen: Array<string>
  readonly bodies: Array<string>
}

const serving = (options: { readonly status?: number; readonly body?: unknown; readonly location?: string; readonly gate?: Deferred.Deferred<void> }) =>
  Effect.gen(function* () {
    const seen: Array<string> = []
    const bodies: Array<string> = []
    const app = Effect.gen(function* () {
      const request = yield* HttpServerRequest.HttpServerRequest
      const body = yield* request.text.pipe(Effect.orElseSucceed(() => ''))
      seen.push(`${request.method} ${request.url} ${request.headers['authorization'] ?? ''}`)
      bodies.push(body)
      if (options.gate !== undefined) {
        yield* Deferred.await(options.gate)
        return HttpServerResponse.jsonUnsafe('', { status: 200 })
      }

      if (options.location !== undefined) return HttpServerResponse.redirect(options.location, { status: options.status ?? 307 })
      return HttpServerResponse.jsonUnsafe(options.body ?? [], { status: options.status ?? 200 })
    })
    const server = yield* makeNodeHttpServer({ port: 0, host: '127.0.0.1' })
    yield* server.serve(app)

    return { url: HttpServer.formatAddress(server.address), seen, bodies } satisfies EndpointPeer
  })

const servingIn = (scope: Scope.Scope, options: Parameters<typeof serving>[0]) => serving(options).pipe(Effect.provideService(Scope.Scope, scope))

/** The `harness.peers` operation, answered by one fixture: the enrolled machines a runtime probe composes jobs for. */
const harnessPeers = defineOperation({
  id: 'harness.peers',
  kind: 'query',
  description: 'The machines this installation may coordinate, as the harness plugin answers them.',
  input: Schema.Struct({}),
  output: Schema.Unknown,
})

/** One derived probe result: what a job answered before a test's own bound cut it short. */
const answerOf = (job: ElsewhereProbeJob): Effect.Effect<ElsewhereProbe, never, Kernel> =>
  job.check.pipe(
    // The scheduler owns the real window; here a short bound proves a hung endpoint answers `pending` rather than hanging.
    Effect.timeoutOption('300 millis'),
    Effect.map(answer => (Option.isSome(answer) ? answer.value : ({ state: 'pending' } satisfies ElsewhereProbe))),
  )

/** The status body a probe sends, decoded here so the test proves it carries nothing a caller chose. */
const StatusInput = Schema.Struct({ states: Schema.Array(Schema.String), limit: Schema.Int })

const probeJobs = (
  options: { readonly store: Parameters<typeof elsewhereProbeJobs>[0]['store']; readonly secrets: Parameters<typeof elsewhereProbeJobs>[0]['secrets'] },
  peers: ReadonlyArray<unknown>,
) =>
  Effect.gen(function* () {
    const kernel = yield* makeKernel([
      definePlugin({
        id: 'harness-peers-fixture',
        version: '1.0.0',
        operations: [harnessPeers],
        setup: Effect.succeed([contribute(harnessPeers).impl({ name: 'fixture', run: () => Effect.succeed(peers) })]),
      }),
    ])
    const jobs = yield* elsewhereProbeJobs(options).pipe(Effect.provideService(Kernel, kernel))

    return { jobs, kernel }
  })

/** The four paired servers and enrolled machines a check covers, plus what must never be dialled or reached. */
const scenario = (body: (peers: Readonly<Record<string, EndpointPeer>>, jobs: ReadonlyArray<ElsewhereProbeJob>) => Effect.Effect<void, unknown>) =>
  it.live(
    'the recorded endpoints, probed with their own credentials and nothing else',
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem
        const path = yield* Path.Path
        const filename = path.join(yield* fs.makeTempDirectoryScoped(), 'elsewhere-server.db')
        const idle = yield* serving({ body: [] })
        const busy = yield* serving({ body: [{ runId: 'run-1', kind: 'agent.turn', threadId: 'th-1', state: 'running' }] })
        const refused = yield* serving({ status: 401, body: { _tag: 'Unauthenticated', reason: 'no' } })
        const forbidden = yield* serving({ status: 403, body: { _tag: 'OperationDenied', reason: 'no read' } })
        const destination = yield* serving({ body: [{ runId: 'run-9', state: 'running' }] })
        // An answer the composed query rules out: a settled state, and one no run lifecycle has.
        const settledAnswer = yield* serving({ body: [{ runId: 'run-2', kind: 'agent.turn', threadId: 'th-2', state: 'completed' }] })
        const futureAnswer = yield* serving({ body: [{ runId: 'run-3', kind: 'agent.turn', threadId: 'th-3', state: 'future-state' }] })
        const redirected = yield* serving({ location: `${destination.url}/invoke/runs.list` })
        const slowScope = yield* Scope.make()
        const gate = yield* Deferred.make<void>()
        const slow = yield* servingIn(slowScope, { gate })
        // A project scope names this one: nothing may dial it, because a project never spends the installation's token.
        const projectOnly = yield* serving({ body: 'redirected' })
        const peers = {
          idle: { ...idle, name: 'idle' },
          busy: { ...busy, name: 'busy' },
          refused: { ...refused, name: 'refused' },
          forbidden: { ...forbidden, name: 'forbidden' },
          redirected: { ...redirected, name: 'redirected' },
          settledAnswer: { ...settledAnswer, name: 'settled-answer' },
          futureAnswer: { ...futureAnswer, name: 'future-answer' },
          destination: { ...destination, name: 'destination' },
          slow: { ...slow, name: 'slow' },
          projectOnly: { ...projectOnly, name: 'project-only' },
        }
        yield* Effect.gen(function* () {
          const store = yield* ConfigStore
          yield* store.write(
            { scope: 'installation' },
            {
              plugins: {
                builtin: {
                  'paired-servers': {
                    config: {
                      servers: [
                        { name: 'idle', url: peers.idle.url, token: 'secret:IDLE' },
                        { name: 'busy', url: peers.busy.url, token: 'secret:BUSY' },
                        { name: 'refused', url: peers.refused.url, token: 'secret:BUSY' },
                        { name: 'forbidden', url: peers.forbidden.url, token: 'secret:BUSY' },
                        { name: 'redirected', url: peers.redirected.url, token: 'secret:IDLE' },
                        // The same origin and port, another path: one host group, one window, two rows.
                        { name: 'redirected-path', url: `${peers.redirected.url}/notre`, token: 'secret:IDLE' },
                        // Two endpoints that list a state this probe never asked for.
                        { name: 'settled-answer', url: peers.settledAnswer.url, token: 'secret:IDLE' },
                        { name: 'future-answer', url: peers.futureAnswer.url, token: 'secret:IDLE' },
                        { name: 'slow', url: peers.slow.url, token: 'secret:IDLE' },
                        // Nothing sets this alias on this machine: the row must say so instead of dialling it.
                        { name: 'unset', url: peers.idle.url, token: 'secret:UNSET' },
                        // A destination smuggled in userinfo is refused, never resolved.
                        { name: 'userinfo', url: `http://user:pass@127.0.0.1:1/invoke/runs.list`, token: 'secret:IDLE' },
                      ],
                    },
                  },
                },
              },
            },
          )
          // A project document names another server with another token: a probe reads the installation scope only.
          yield* store.write(
            { scope: 'project', project: '/tmp/redirect-me' },
            {
              plugins: {
                builtin: {
                  'paired-servers': { config: { servers: [{ name: 'project-only', url: peers.projectOnly.url, token: 'secret:BUSY' }] } },
                },
              },
            },
          )
          const secrets = yield* Secrets
          const { jobs, kernel: probeKernel } = yield* probeJobs({ store, secrets }, [
            // An enrolled machine with its own recorded endpoint and token: dialled like a paired server.
            { peerId: 'builder', kind: 'worker', machineId: 'm-builder', endpoint: { url: peers.busy.url, tokenRef: 'secret:BUSY' } },
            // One enrolled with no endpoint: it answers `unknown` with what records one, and dials nothing.
            { peerId: 'ghost', kind: 'worker', machineId: 'm-ghost', endpoint: null },
            // One enrolled the way `notre serve` prints it: ws:// maps to http, and the machine is dialled like a server.
            { peerId: 'wsbox', kind: 'worker', machineId: 'm-wsbox', endpoint: { url: peers.idle.url.replace('http://', 'ws://'), tokenRef: 'secret:IDLE' } },
          ])
          // Composition dials nothing: every server's log is empty until a check runs.
          assert.deepStrictEqual(
            Object.values(peers).map(peer => peer.seen.length),
            Object.values(peers).map(() => 0),
          )
          // Two handed addresses that resolve to one origin are one host group; another origin is another.
          const groupOf = (name: string) => jobs.find(job => job.rowId === `server:${name}`)?.group
          assert.strictEqual(groupOf('redirected'), groupOf('redirected-path'), 'one origin and port is one host group')
          assert.notStrictEqual(groupOf('redirected'), groupOf('idle'), 'another origin is another host group')
          assert.strictEqual(jobs.find(job => job.rowId === 'machine:builder')?.group, `http:${new URL(peers.busy.url).origin}`)
          assert.strictEqual(jobs.find(job => job.rowId === 'machine:wsbox')?.group, groupOf('idle'), 'a ws:// machine resolves to its http origin')

          const answers = new Map<string, ElsewhereProbe>()
          for (const job of jobs) answers.set(job.rowId, yield* answerOf(job).pipe(Effect.provideService(Kernel, probeKernel)))
          yield* Deferred.succeed(gate, undefined)
          yield* Scope.close(slowScope, Exit.void)

          assert.deepStrictEqual(answers.get('server:idle'), { state: 'idle' })
          assert.deepStrictEqual(answers.get('server:busy'), { state: 'running' })
          assert.strictEqual(answers.get('server:refused')?.state, 'refused')
          assert.include(answers.get('server:refused')?.hint ?? '', '--replace', 'a 401 says how to re-pair the paired server')
          assert.strictEqual(answers.get('server:forbidden')?.state, 'refused')
          assert.include(answers.get('server:forbidden')?.hint ?? '', 'permission', 'a 403 names the missing read permission')
          assert.strictEqual(answers.get('server:redirected')?.state, 'unknown')
          assert.include(answers.get('server:redirected')?.hint ?? '', 'never follows one', 'a 3xx is a repair hint, not a follow')
          // A listing the composed query rules out is not a verdict about that endpoint: never running, never idle.
          assert.deepStrictEqual(answers.get('server:settled-answer'), {
            state: 'unknown',
            hint: 'that endpoint listed a run state this probe did not ask for: update it, then run Check now again',
          })
          assert.deepStrictEqual(answers.get('server:future-answer'), {
            state: 'unknown',
            hint: 'that endpoint listed a run state this probe did not ask for: update it, then run Check now again',
          })
          assert.deepStrictEqual(peers.destination.seen, [], 'the redirect destination was never asked')
          assert.deepStrictEqual(answers.get('machine:builder'), { state: 'running' }, 'an enrolled endpoint answers like a paired server')
          const ghost = answers.get('machine:ghost')
          assert.strictEqual(ghost?.state, 'unknown')
          assert.include(ghost?.hint ?? '', 'notre harness peer-enroll ghost', 'a machine with no endpoint says how to record one')
          assert.deepStrictEqual(answers.get('machine:wsbox'), { state: 'idle' }, 'a ws:// enrolled address is probed over http')
          assert.deepStrictEqual(answers.get('server:unset'), {
            state: 'refused',
            hint: 'its stored token is not set on this machine: `notre secrets list` shows which, then `notre secrets set <ALIAS>`',
          })
          assert.deepStrictEqual(
            peers.idle.seen.filter(line => line.includes('/invoke/runs.list')).length,
            2,
            'the two server rows that share the token dialed once each',
          )
          const userinfo = answers.get('server:userinfo')
          assert.strictEqual(userinfo?.state, 'unknown')
          assert.include(userinfo?.hint ?? '', 'carries userinfo')
          assert.deepStrictEqual(peers.projectOnly.seen, [], 'a project document cannot redirect a stored credential')

          // One POST per dialled endpoint to the transport's own unary channel, with the token this machine keeps for it.
          assert.include(peers.idle.seen[0] ?? '', 'POST /invoke/runs.list Bearer token-idle')
          assert.include(peers.busy.seen[0] ?? '', 'POST /invoke/runs.list Bearer token-busy')
          const sent = Schema.decodeUnknownOption(StatusInput)(JSON.parse(peers.busy.bodies[0] ?? 'null'))
          assert.isTrue(Option.isSome(sent), 'the body is the status input')
          if (Option.isSome(sent)) assert.deepStrictEqual(sent.value, { states: ['queued', 'running', 'waitingApproval', 'waiting', 'paused'], limit: 1 })
          assert.notInclude(peers.busy.bodies[0] ?? '', 'threadId')

          yield* body(peers, jobs)
        }).pipe(
          Effect.provide(
            Layer.mergeAll(
              sqliteConfigStore.pipe(Layer.provide(SqlitePlatform.node({ filename }))),
              // The two aliases this machine keeps; `UNSET` stays unset, which is the row that must not dial anything.
              layerEnvSecrets().pipe(
                Layer.provide(
                  ConfigProvider.layer(ConfigProvider.fromEnv({ env: { NOTRECODE_SECRET_IDLE: 'token-idle', NOTRECODE_SECRET_BUSY: 'token-busy' } })),
                ),
              ),
            ),
          ),
        )
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
    20_000,
  )

describe('the runtime Elsewhere probe jobs', () => {
  scenario(() => Effect.void)
})

describe('endpoint normalization', () => {
  it('maps ws(s) to http(s) and keeps one exact origin per endpoint', () => {
    assert.deepStrictEqual(normalizeEndpoint('ws://box:3000/'), { ok: true, endpoint: { origin: 'http://box:3000', url: 'http://box:3000' } })
    assert.deepStrictEqual(normalizeEndpoint('wss://box/notre'), { ok: true, endpoint: { origin: 'https://box', url: 'https://box/notre' } })
    assert.deepStrictEqual(normalizeEndpoint('https://box:8443/base/'), { ok: true, endpoint: { origin: 'https://box:8443', url: 'https://box:8443/base' } })
  })

  it('refuses a destination or a credential smuggled in the address', () => {
    assert.isFalse(normalizeEndpoint('http://user:pass@box:3000').ok)
    assert.isFalse(normalizeEndpoint('http://box:3000/?redirect=http://evil').ok)
    assert.isFalse(normalizeEndpoint('http://box:3000/#frag').ok)
    assert.isFalse(normalizeEndpoint('ftp://box:3000').ok)
    assert.isFalse(normalizeEndpoint('not a url').ok)
  })
})
