import { assert, describe, it } from '@effect/vitest'
import { SqlitePlatform } from '@notrecode/storage-sqlite'
import { Config, Context, Effect, FileSystem, Layer, Option, Path, Schema } from 'effect'
import { SqlClient } from 'effect/sql'
import { spawnLongRunning } from './support/processes.ts'
import { buildCli, freePort, installation, notre, notreOk, platform } from './support/installation.ts'

const MessagePage = Schema.Struct({
  messages: Schema.Array(
    Schema.Struct({
      seq: Schema.Number,
      author: Schema.Struct({ id: Schema.String }),
      parts: Schema.Array(Schema.Unknown),
    }),
  ),
})

const Created = Schema.Struct({ did: Schema.String })

/** Message rows in one installation's own database file, read through a separate connection. */
const messageRowsIn = (databasePath: string) =>
  Effect.gen(function* () {
    const context = yield* Layer.build(SqlitePlatform.node({ filename: databasePath }))
    const sql = Context.get(context, SqlClient.SqlClient)
    return yield* sql<{ readonly seq: number }>`SELECT seq FROM messages ORDER BY seq`
  }).pipe(Effect.scoped, Effect.orDie)

const Offers = Schema.Struct({ offers: Schema.Array(Schema.Struct({ kind: Schema.String, resource: Schema.String })), accepted: Schema.Number })
const RemoteRun = Schema.Struct({ runId: Schema.String, state: Schema.String, reply: Schema.NullOr(Schema.String) })
const RemoteCommand = Schema.Struct({ exitCode: Schema.NullOr(Schema.Number), stdout: Schema.String, ranOn: Schema.String })
const plantedKey = `sk-ant-api03-${'P'.repeat(24)}accept`

/** Recorded CLI output (golden rule 9) next to the CLI's other samples; written only with `NOTRECODE_SCREENSHOTS=1`. */
const recordOutput = (options: {
  readonly name: string
  readonly command: string
  readonly text: string
  readonly replace: ReadonlyArray<readonly [string, string]>
}) =>
  Effect.gen(function* () {
    const enabled = yield* Config.option(Config.String('NOTRECODE_SCREENSHOTS')).pipe(Effect.orElseSucceed(() => Option.none<string>()))
    if (Option.getOrUndefined(enabled) !== '1') return
    const fs = yield* FileSystem.FileSystem
    const path = yield* Path.Path
    const directory = path.resolve(import.meta.dirname, '..', '..', '..', 'apps', 'cli', 'artifacts')
    const normalized = options.replace
      .reduce((text, [from, to]) => (from === '' ? text : text.replaceAll(from, to)), options.text)
      .replace(/\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z/gu, '<time>')
    yield* fs.writeFileString(path.join(directory, `${options.name}.txt`), `$ ${options.command}\n${normalized}`)
  })

const tokenA = 'installation-a-token'
const tokenB = 'installation-b-token'
const secretA = { NOTRECODE_SECRET_A: tokenA }
const secretB = { NOTRECODE_SECRET_B: tokenB }

const configOf = (port: number, alias: 'A' | 'B', participant: { readonly id: string; readonly kind: 'human' }) => ({
  server: { host: '127.0.0.1', port, tokens: [{ token: `secret:${alias}`, participant }] },
  participant,
  plugins: {
    builtin: {
      federation: { enabled: true, config: { publicUrl: `http://127.0.0.1:${port}` } },
      // A hosts a fleet coordinator too, so it can share one of its workers.
      ...(alias === 'A' ? { fleet: { enabled: true, config: { listen: { host: '127.0.0.1', port: 0 } } } } : {}),
    },
  },
})

/** The `notre worker join <url> --token <t>` line `notre fleet enroll` prints. */
const joinOf = (stdout: string) => {
  const line = stdout
    .trim()
    .split('\n')
    .find(candidate => candidate.startsWith('notre worker join '))
  const [, , , url, , token] = (line ?? '').split(' ')
  return { url: url ?? '', token: token ?? '' }
}

describe('criterion 10: two installations share one thread, one agent and one worker without merging databases', () => {
  it.live(
    'two `notre serve` installations: `notre share`/`notre accept` hand bob a thread; `notre agents share` and `notre workers share` hand him an agent and a worker he finds with `notre peers discover`; he runs both on A; only A stores the thread; redaction and revocation hold',
    () =>
      Effect.gen(function* () {
        const path = yield* Path.Path
        const cli = yield* buildCli
        const a = yield* installation()
        const b = yield* installation()
        const portA = yield* freePort
        const portB = yield* freePort
        const alice = { id: 'alice', kind: 'human' as const }
        yield* a.writeConfig(configOf(portA, 'A', alice))
        yield* b.writeConfig(configOf(portB, 'B', { id: 'local', kind: 'human' }))

        // Each installation is its own `notre serve` process: own SQLite file, own key, own port.
        // A's agent answers from a scripted model (the real models path) with a planted key, to prove the reply is redacted.
        const script = path.join(a.root, 'turns.json')
        const reply = { text: [`Reviewed the schema. Deploy with ${plantedKey}.`] }
        yield* a.writeText(script, JSON.stringify([reply, reply]))
        const servedA = yield* spawnLongRunning('node', [cli, 'serve'], { cwd: a.project, env: { ...a.env, ...secretA, NOTRECODE_SCRIPTED_MODEL: script } })
        const servedB = yield* spawnLongRunning('node', [cli, 'serve'], { cwd: b.project, env: { ...b.env, ...secretB } })
        const urlA = yield* servedA.waitFor(/^http:\/\//)
        yield* servedB.waitFor(/^http:\/\//)
        assert.notStrictEqual(portA, portB)

        const identityA = (yield* notreOk(cli, a, ['federation', 'id'], secretA)).stdout.trim().split('\n')[0] ?? ''
        const identityB = (yield* notreOk(cli, b, ['federation', 'id'], secretB)).stdout.trim().split('\n')[0] ?? ''
        assert.match(identityA, /^did:key:z/)
        assert.match(identityB, /^did:key:z/)
        assert.notStrictEqual(identityA, identityB, 'independent installations, independent keys')

        const thread = (yield* notreOk(cli, a, ['threads', 'new', 'cross-installation design review'], secretA)).stdout.trim().split('\n')[0] ?? ''
        assert.isNotEmpty(thread)

        // Bob's participant key lives on B; the invitation names its did.
        const created = yield* notreOk(cli, b, ['op', 'run', 'identities.ensure', '{"name":"bob"}'], secretB)
        const bob = yield* Schema.decodeUnknownEffect(Schema.fromJsonString(Created))(created.stdout.trim())
        // Local calls on B now run as bob: the capability is checked against the authenticated participant id.
        yield* b.writeConfig(configOf(portB, 'B', { id: bob.did, kind: 'human' }))

        const shared = yield* notreOk(cli, a, ['share', thread, '--with', bob.did], secretA)
        const invitation = shared.stdout.trim().split('\n')[0] ?? ''
        assert.include(invitation, 'notre://', 'the invitation is JSON naming the owner-keyed resource')
        const accepted = yield* notreOk(cli, b, ['accept', invitation], secretB)
        assert.include(accepted.stdout, 'notre://')

        const remote = yield* notreOk(cli, b, ['threads', 'remote', 'list'], secretB)
        assert.include(remote.stdout, 'notre://')
        assert.include(remote.stdout, urlA, 'the current host is the address A published')

        const resource = `notre://${identityA.slice('did:key:'.length)}/thread/${thread}`
        assert.include(invitation, resource)

        // Bob posts to A's thread from his own installation: A, the single writer, assigns seq.
        const fromBob = yield* notreOk(
          cli,
          b,
          ['op', 'run', 'messages.send', JSON.stringify({ thread: resource, parts: [{ _tag: 'Text', text: 'agreed, I will add it' }] })],
          secretB,
        )
        assert.include(fromBob.stdout, '"seq": 1')
        assert.include(fromBob.stdout, bob.did, 'provenance names bob at the host')

        // A replies locally; both read the same page through A's contract.
        yield* notreOk(
          cli,
          a,
          ['op', 'run', 'messages.send', JSON.stringify({ thread: resource, parts: [{ _tag: 'Text', text: 'the schema needs a version field' }] })],
          secretA,
        )
        const readByA = yield* notreOk(cli, a, ['op', 'run', 'messages.list', JSON.stringify({ thread: resource })], secretA)
        const readByB = yield* notreOk(cli, b, ['op', 'run', 'messages.list', JSON.stringify({ thread: resource })], secretB)
        const pageA = yield* Schema.decodeUnknownEffect(Schema.fromJsonString(MessagePage))(readByA.stdout.trim())
        const pageB = yield* Schema.decodeUnknownEffect(Schema.fromJsonString(MessagePage))(readByB.stdout.trim())
        assert.deepStrictEqual(
          pageA.messages.map(message => [message.seq, message.author.id]),
          [
            [1, bob.did],
            [2, alice.id],
          ],
          'A, the single writer, assigned seq for both',
        )
        assert.deepStrictEqual(
          pageB.messages.map(message => message.seq),
          [1, 2],
          'B sees the same thread through A',
        )

        // No merge: the messages exist only in A's file.
        const databaseOf = (home: string) => path.join(home, 'data', 'notrecode.sqlite')
        assert.deepStrictEqual(
          (yield* messageRowsIn(databaseOf(a.home))).map(row => row.seq),
          [1, 2],
        )
        assert.deepStrictEqual(yield* messageRowsIn(databaseOf(b.home)), [])

        // One agent and one worker: A shares its default agent and a fleet worker with bob; bob discovers both by url.
        const enrolled = yield* notreOk(cli, a, ['fleet', 'enroll', '--remote-url', urlA], secretA)
        const join = joinOf(enrolled.stdout)
        const worker = yield* spawnLongRunning(
          'node',
          [cli, 'worker', 'join', join.url, '--token', join.token, '--id', 'a-worker', '--slots', '1', '--home', path.join(a.root, 'a-worker')],
          { cwd: a.root, env: a.env },
        )
        yield* worker.waitFor(/^joined /)
        const agentShare = yield* notreOk(cli, a, ['agents', 'share', 'default', '--with', bob.did, '--scope', 'invoke'], {
          ...secretA,
          NOTRECODE_SCRIPTED_MODEL: script,
        })
        const workerShare = yield* notreOk(cli, a, ['workers', 'share', 'a-worker', '--with', bob.did, '--scope', 'invoke'], secretA)
        const agentResource = `notre://${identityA.slice('did:key:'.length)}/agent/default`
        const workerResource = `notre://${identityA.slice('did:key:'.length)}/worker/a-worker`
        assert.include(agentShare.stdout, agentResource)
        assert.include(workerShare.stdout, workerResource)

        const discovered = yield* notreOk(cli, b, ['peers', 'discover', urlA, '--accept', '--json'], secretB)
        const offers = yield* Schema.decodeUnknownEffect(Schema.fromJsonString(Offers))(discovered.stdout.trim())
        assert.deepStrictEqual(offers.offers.map(offer => offer.kind).sort(), ['agent', 'thread', 'worker'], 'one thread, one agent, one worker')
        assert.strictEqual(offers.accepted, 3)
        const discoveredText = yield* notreOk(cli, b, ['peers', 'discover', urlA], secretB)

        // Bob runs A's agent from B: the loop, the model and the run stay on A; the reply comes back redacted.
        const ranAgent = yield* notreOk(cli, b, ['agents', 'remote', 'run', agentResource, '--text', 'review the schema change', '--json'], secretB)
        const agentRun = yield* Schema.decodeUnknownEffect(Schema.fromJsonString(RemoteRun))(ranAgent.stdout.trim())
        assert.strictEqual(agentRun.state, 'completed')
        assert.include(agentRun.reply ?? '', 'Reviewed the schema.')
        assert.notInclude(ranAgent.stdout, plantedKey, 'the planted key never left A')
        assert.include(agentRun.reply ?? '', '[redacted:anthropic-key]')
        const ranAgentText = yield* notreOk(cli, b, ['agents', 'remote', 'run', agentResource, '--text', 'once more'], secretB)
        assert.notInclude(ranAgentText.stdout, plantedKey)

        // Bob dispatches fleet work to A's worker from B: the files travel with the call, A's coordinator runs them there.
        const ranWorker = yield* notreOk(
          cli,
          b,
          [
            'op',
            'run',
            'workers.remote.run',
            JSON.stringify({
              worker: workerResource,
              command: `${process.execPath} ok.mjs`,
              files: [{ path: 'ok.mjs', text: "console.log('ran on the shared worker')" }],
            }),
          ],
          secretB,
        )
        const workerRun = yield* Schema.decodeUnknownEffect(Schema.fromJsonString(RemoteCommand))(ranWorker.stdout.trim())
        assert.deepStrictEqual([workerRun.exitCode, workerRun.ranOn, workerRun.stdout.trim()], [0, 'a-worker', 'ran on the shared worker'])

        assert.deepStrictEqual(yield* messageRowsIn(databaseOf(b.home)), [], 'the agent threads live on A; B still stores no message')

        const shares = yield* notreOk(cli, a, ['shares', 'list'], secretA)
        const audit = yield* notreOk(cli, a, ['shares', 'audit', '--json'], secretA)
        assert.include(audit.stdout, '"agents.remote.run"')
        assert.include(audit.stdout, '"workers.remote.run"')
        const replace: ReadonlyArray<readonly [string, string]> = [
          [identityA.slice('did:key:'.length), '<A key>'],
          [bob.did.slice('did:key:'.length), '<bob key>'],
          [urlA, '<A url>'],
          [thread, '<thread>'],
          [process.execPath, 'node'],
        ]
        yield* recordOutput({
          name: 'federation-agents-share',
          command: 'notre agents share default --with <bob did> --scope invoke',
          text: `${agentShare.stdout}${agentShare.stderr}`,
          replace,
        })
        yield* recordOutput({
          name: 'federation-peers-discover',
          command: 'notre peers discover <A url>',
          text: `${discoveredText.stdout}${discoveredText.stderr}`,
          replace,
        })
        yield* recordOutput({
          name: 'federation-agents-remote-run',
          command: "notre agents remote run <agent> --text 'once more'",
          text: `${ranAgentText.stdout}${ranAgentText.stderr}`,
          replace,
        })
        yield* recordOutput({ name: 'federation-shares-list', command: 'notre shares list', text: `${shares.stdout}${shares.stderr}`, replace })

        // Revocation: A revokes bob's capability; the host refuses his next call.
        const rowsBeforeRevoke = (yield* messageRowsIn(databaseOf(a.home))).length
        const parsed = yield* Schema.decodeUnknownEffect(
          Schema.fromJsonString(Schema.Struct({ capability: Schema.Struct({ capability: Schema.Struct({ id: Schema.String }) }) })),
        )(invitation)
        yield* notreOk(
          cli,
          a,
          ['op', 'run', 'capabilities.revoke', JSON.stringify({ resource, capabilityId: parsed.capability.capability.id, confirm: true })],
          secretA,
        )
        const denied = yield* notre(
          cli,
          b,
          ['op', 'run', 'messages.send', JSON.stringify({ thread: resource, parts: [{ _tag: 'Text', text: 'one more thing' }] })],
          secretB,
        )
        assert.notStrictEqual(denied.exitCode, 0, 'the revoked capability is refused')
        assert.include(`${denied.stdout}\n${denied.stderr}`, 'capability')
        assert.strictEqual((yield* messageRowsIn(databaseOf(a.home))).length, rowsBeforeRevoke, 'the refused call wrote nothing')
      }).pipe(Effect.scoped, Effect.provide(platform)),
    // Two server processes, a fleet worker process, a key per installation, and about twenty short CLI calls on two homes.
    60_000,
  )
})
