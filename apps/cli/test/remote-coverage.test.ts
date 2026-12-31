import * as NodeServices from '@effect/platform-node/NodeServices'
import { assert, describe, it } from '@effect/vitest'
import { Effect, FileSystem, Layer, Path, Schema, type Scope } from 'effect'
import { FetchHttpClient, HttpClient, HttpClientRequest } from 'effect/http'
import { commandTable } from '../src/command-table.ts'
import { runCliIn, startCli } from '@notrecode/cli-testing'
import { scratch } from '@notrecode/cli-testing/scratch'
import { expand } from './distributed-operations.ts'

const live = (name: string, test: () => Effect.Effect<void, unknown, NodeServices.NodeServices | Scope.Scope>, timeout?: number) =>
  it.live(name, () => test().pipe(Effect.scoped, Effect.provide(NodeServices.layer), Effect.orDie), timeout)

/** A case that also calls the server over HTTP, so it provides a fetch client beside the platform services. */
const liveHttp = (name: string, test: () => Effect.Effect<void, unknown, NodeServices.NodeServices | HttpClient.HttpClient | Scope.Scope>, timeout?: number) =>
  it.live(name, () => test().pipe(Effect.scoped, Effect.provide(Layer.mergeAll(NodeServices.layer, FetchHttpClient.layer)), Effect.orDie), timeout)

/**
 * What a `@default` token may read for the batches that follow (settings, workspaces, processes, this installation's
 * own facts) and the writes it must never reach. Both halves are the exposure groups' decision, mirrored here so a
 * group edit that misfiles one of them fails a test instead of widening what any client token can do.
 */
const defaultReads = [
  'config.get',
  'config.diff',
  'config.search',
  'config.schema',
  'workspaces.list',
  'workspaces.status',
  'processes.list',
  'capabilities.list',
] as const

/** Reads only a full client (`@ui`) gets: the UI names this installation; a `@default` token does not. */
const uiReads = ['federation.installation.info'] as const

/**
 * Moved out of `@default` on 2026-11-26 (a refactor had widened it): process output can contain secrets, and the
 * permission panel names what every plugin may do. The secret catalog names every alias, the variable behind it and
 * where it is used, and the leftovers preview names stale workspace roots and the changes they hold. All stay on an
 * `@admin` token. Following a process log (`processes.follow`, `notre processes logs -f`) reads the same output.
 */
const adminReads = [
  'processes.logs',
  'processes.follow',
  'plugins.permissions',
  'secrets.list',
  // Every store, its state and the path it keeps values in: the same decision as the alias list.
  'secrets.backends',
  'leftovers.list',
  'traces.list',
  'traces.get',
] as const

/** `@admin` only: each one writes a file, a repository, a running process or a row another installation would read. */
const adminWrites = [
  'workspaces.create',
  'workspaces.integrate',
  'workspaces.remove',
  'checkpoints.rewind',
  'processes.start',
  'processes.stop',
  'config.unset',
  'config.undo',
  'config.revert',
  'config.set',
  'config.import',
  'memory.note',
  'threads.import',
  'mcp.servers.add',
  'triggers.remove',
  // Confirming a device by its match code is the owner's decision to admit it: pairing, listing, confirming and
  // revoking are one family, and all of them are @admin (devices.self stays @default for the device itself).
  'devices.confirm',
  // Storing a pasted key and deleting one: a client token never writes a credential, or removes the owner's.
  'secrets.set',
  'secrets.remove',
] as const

/** Every command bound to a server (`remote.url` in its manifest), so its help must accept the server flags. */
const overServer = commandTable.filter(entry => entry.remote !== undefined && 'via' in entry.remote && entry.remote.via === 'url').map(entry => entry.path)

/** Every hand-written command that takes `--remote` / `--remote-url` like a generated one, so its help must list both. */
const overRemote = commandTable.filter(entry => entry.remote !== undefined && 'via' in entry.remote && entry.remote.via === 'remote').map(entry => entry.path)

/**
 * Commands that stay in this process; a contributed one declares that in its manifest (`remote.localOnly`) with a reason.
 * The bare entry (an empty path: `notre` with a prompt) has no help of its own to check.
 */
const localOnly = commandTable.flatMap(entry =>
  entry.remote !== undefined && 'localOnly' in entry.remote && entry.path !== '' ? [{ path: entry.path, reason: entry.remote.localOnly }] : [],
)

describe('remote coverage', () => {
  it('every hand-written command that calls operations either reaches a server or says why it stays local', () => {
    // None is left: a new command without a `remote` field fails here until it reaches a remote installation
    // (`via: 'remote'` with `withCaller`, `via: 'url'`) or is marked `localOnly` with the reason.
    assert.deepStrictEqual(
      commandTable
        .filter(entry => entry.target.kind !== 'local' && entry.remote === undefined)
        .map(entry => entry.path)
        .sort(),
      [],
    )
  })

  live(
    'a server-bound command documents --remote-url and --server, never --url',
    () =>
      Effect.gen(function* () {
        const dirs = yield* scratch
        assert.isAbove(overServer.length, 0, 'a `remote.url` row exists to check')
        for (const path of overServer) {
          const help = yield* runCliIn({ home: dirs.home, project: dirs.project, args: [...path.split(' '), '--help'] })
          assert.isTrue(help.success, `${path} --help: ${help.output}`)
          assert.include(help.output, '--remote-url', `notre ${path} lists --remote-url`)
          assert.include(help.output, '--server', `notre ${path} lists the paired-server alias --server`)
          assert.notMatch(help.output, /--url\b/u, `notre ${path} names no flag of its own: the server flags are the CLI's`)
        }
      }),
    // Each --help of a server-bound command boots the core runtime once: 8 commands, over 2 s at load 30.
    90_000,
  )

  live(
    'a hand-written command that can call the server documents --remote-url, like a generated one',
    () =>
      Effect.gen(function* () {
        const dirs = yield* scratch
        for (const path of overRemote) {
          const help = yield* runCliIn({ home: dirs.home, project: dirs.project, args: [...path.split(' '), '--help'] })
          assert.isTrue(help.success, `${path} --help: ${help.output}`)
          assert.include(help.output, '--remote-url', `notre ${path} lists --remote-url`)
          assert.include(help.output, '--remote', `notre ${path} lists --remote`)
          assert.include(help.output, '--server', `notre ${path} lists the paired-server alias --server`)
        }
      }),
    // 71 hand-written commands, each booting the core runtime once: measured 10.8 s for the whole loop (151 ms per
    // command) on 2026-11-26 while this file's siblings ran on the same box at load 14. The budget is 2 s per command,
    // so a loaded machine reports a command that stopped accepting `--remote` instead of a timeout.
    240_000,
  )

  live(
    'a command that stays in this process says why, and its help offers no server',
    () =>
      Effect.gen(function* () {
        const dirs = yield* scratch
        for (const each of localOnly) {
          assert.isAbove(each.reason.trim().length, 0, `${each.path} needs a reason`)
          const help = yield* runCliIn({ home: dirs.home, project: dirs.project, args: [...each.path.split(' '), '--help'] })
          assert.isTrue(help.success, `${each.path} --help: ${help.output}`)
          assert.notInclude(help.output, '--remote', `notre ${each.path} stays in this process: ${each.reason}`)
        }
      }),
    // One boot per local-only command (13 today, around 150 ms each while siblings run): a command that grew a
    // `--remote` it does not honour fails here instead of timing out.
    90_000,
  )

  it('a @default token reads what the later batches need and reaches none of those writes', () => {
    const plain = expand(['@default'])
    const admin = expand(['@default', '@admin'])
    assert.includeMembers([...plain], [...defaultReads])
    const ui = expand(['@default', '@ui'])
    for (const read of uiReads) {
      assert.notInclude(plain, read, `${read} is @ui: a @default token must not reach it`)
      assert.include(ui, read, `@ui serves ${read}`)
    }
    for (const read of adminReads) {
      assert.notInclude(plain, read, `${read} is @admin: a client token must not reach it`)
      assert.include(admin, read, `@admin serves ${read}`)
    }
    for (const write of adminWrites) {
      assert.notInclude(plain, write, `${write} writes state, so only @admin may serve it`)
      assert.include(admin, write, `@admin adds ${write}`)
    }
  })

  /**
   * The server-clients reads (plans/remote-visibility, chunk B1) name every connected participant, its address and host,
   * the thread it works on and whether this installation is serving at all. That is other people's data, including the
   * owner's own Mac seen from a phone, so rule 11 keeps the whole family on `@admin`; a `@default` or `@ui` token is
   * refused rather than served a shortened list.
   */
  it('the server-clients reads reveal who is connected from where, so only @admin serves them', () => {
    const admin = expand(['@default', '@admin'])
    const refused = [expand(['@default']), expand(['@default', '@ui'])]
    for (const operation of ['server.clients', 'server.activity', 'server.history']) {
      assert.include(admin, operation, `@admin serves ${operation}`)
      for (const expose of refused)
        assert.notInclude(expose, operation, `${operation} names other participants and their addresses, so a client or UI token must not reach it`)
    }
  })

  /**
   * Minting a browser login, listing and revoking browser sessions, and the servers this installation signs into
   * (plans/serve-web, chunk B0) are one decision: each one hands out or lists credentials for the served web UI. A
   * `@default` or `@ui` token is refused rather than served a shortened list. `web.redeem` and `web.resume` are in no group
   * at all: only the `/web/login` and `/web/resume` routes call them, as service invocations.
   */
  it('the web login and session operations are @admin, and web.redeem and web.resume are in no exposure group', () => {
    const admin = expand(['@default', '@admin'])
    const refused = [expand(['@default']), expand(['@default', '@ui']), expand(['@default', '@ui', '@tools'])]
    for (const operation of ['web.signIn', 'web.sessions', 'web.revoke', 'web.passkeyRemove', 'web.pinRemove', 'web.servers', 'web.open']) {
      assert.include(admin, operation, `@admin serves ${operation}`)
      for (const expose of refused)
        assert.notInclude(expose, operation, `${operation} mints or lists browser credentials, so a client or UI token must not reach it`)
    }
    for (const expose of [...refused, expand(['@default', '@admin', '@ui'])])
      for (const preAuth of [
        'web.redeem',
        'web.resume',
        'web.tailnet',
        'web.pinStatus',
        'web.pinSave',
        'web.pinClear',
        'web.pinUnlock',
        'web.pinActivity',
        'web.passkeyChallenge',
        'web.passkeySave',
        'web.passkeyRecoverChallenge',
        'web.passkeyRecover',
      ])
        assert.notInclude(expose, preAuth, `${preAuth} is pre-auth: only its /web route calls it, never an exposed token`)
  })

  /**
   * Participant profiles: a client renders every author, watcher and device with a name, so the five reads and the
   * caller's own edits are `@default`. Editing another identity (`setFor`) and listing every stored profile (`list`, who
   * exists here and what other installations announced) are `@admin`; the peer-only `announce` is in no group, so a
   * client token is refused it and only the federation allowlist reaches it.
   */
  it('participants reads and the caller’s own edits are @default, editing another identity or listing all is @admin', () => {
    const plain = expand(['@default'])
    const ui = expand(['@default', '@ui'])
    const admin = expand(['@default', '@admin'])
    for (const operation of ['participants.get', 'participants.resolve', 'participants.set', 'participants.nickname', 'participants.avatar']) {
      assert.include(plain, operation, `${operation} renders a client’s authors and edits only the caller`)
      assert.include(admin, operation, `@admin serves ${operation}`)
    }
    for (const operation of ['participants.setFor', 'participants.list']) {
      assert.notInclude(plain, operation, `${operation} edits another identity or lists every participant, so a client token must not reach it`)
      assert.notInclude(ui, operation, `${operation} edits another identity or lists every participant, so a UI token must not reach it`)
      assert.include(admin, operation, `@admin serves ${operation}`)
    }
    for (const expose of [plain, ui, admin])
      assert.notInclude(expose, 'participants.announce', 'the peer allowlist reaches participants.announce; no client token does')
  })

  it('config.export and the capability grants are @admin, the family a client token never reaches', () => {
    const plain = expand(['@default'])
    const admin = expand(['@default', '@admin'])
    for (const operation of ['config.export', 'capabilities.grant', 'capabilities.accept']) {
      assert.notInclude(plain, operation, `${operation} hands out this installation's settings or acts for it, so a client token must not reach it`)
      assert.include(admin, operation, `@admin serves ${operation}`)
    }
  })

  liveHttp(
    'the running server refuses a @default token one of those writes or an @admin read with 403 and answers a read',
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem
        const path = yield* Path.Path
        const dirs = yield* scratch
        // No `server.expose`: the installation's default, `@default`.
        yield* fs.writeFileString(
          path.join(dirs.home, 'config.json'),
          JSON.stringify({ server: { tokens: [{ token: 'secret:ME', participant: { id: 'me', kind: 'human' } }] } }),
        )
        const server = yield* startCli({ home: dirs.home, project: dirs.project, args: ['serve', '--port', '0'], env: { NOTRECODE_SECRET_ME: 'me-token' } })
        const url = yield* server.nextLine
        const post = (operation: string) =>
          Effect.gen(function* () {
            const client = yield* HttpClient.HttpClient
            const response = yield* client.execute(
              HttpClientRequest.post(`${url}/invoke/${operation}`).pipe(
                HttpClientRequest.setHeader('authorization', 'Bearer me-token'),
                HttpClientRequest.bodyJsonUnsafe(operation === 'config.get' ? { key: 'participant' } : { thread: 'none' }),
              ),
            )

            return { status: response.status, body: yield* response.json }
          })
        const read = yield* post('config.get')
        assert.strictEqual(read.status, 200, `config.get on a @default token: ${JSON.stringify(read.body)}`)
        const write = yield* post('workspaces.create')
        assert.strictEqual(write.status, 403, `workspaces.create on a @default token: ${JSON.stringify(write.body)}`)
        assert.include(JSON.stringify(write.body), 'server.expose', 'the refusal says how to allow it')
        // Process output may hold secrets: reading a log is an @admin call, not a default client read.
        const logs = yield* post('processes.logs')
        assert.strictEqual(logs.status, 403, `processes.logs on a @default token: ${JSON.stringify(logs.body)}`)
        assert.include(JSON.stringify(logs.body), 'server.expose', 'the refusal says how to allow it')
        // Secret names, the stores and their paths, stale workspace paths and the changes they hold: @admin reads too.
        // A @default token is refused the credential writes for the same reason: they are not on its exposure list.
        for (const operation of ['secrets.list', 'secrets.backends', 'secrets.set', 'secrets.remove', 'leftovers.list']) {
          const refused = yield* post(operation)
          assert.strictEqual(refused.status, 403, `${operation} on a @default token: ${JSON.stringify(refused.body)}`)
          assert.include(JSON.stringify(refused.body), 'server.expose', 'the refusal says how to allow it')
        }
        yield* server.stop
      }),
    // `notre serve` boots the whole CLI profile in this process, then two HTTP calls: over 2 s at load 30.
    120_000,
  )

  it('device management is one @admin family, so a new member cannot land in the default group by omission', () => {
    const admin = expand(['@admin'])
    const deviceManagement = admin.filter(operation => operation.startsWith('devices.') || operation.startsWith('relay.') || operation.startsWith('pairing.'))
    assert.includeMembers(deviceManagement, [
      'devices.pair',
      'devices.list',
      'devices.revoke',
      'devices.confirm',
      'relay.status',
      'relay.pair',
      'pairing.offer',
      'pairing.requests',
      'pairing.decide',
      // Joining a link decides whom this machine trusts as much as admitting a device does. `notre join` itself runs in the
      // joining machine's own kernel, so it needs no transport grant; a `@tools` token joining one does, and must not.
      'pairing.accept',
    ])
    for (const operation of deviceManagement)
      assert.notInclude(expand(['@default']), operation, `${operation} manages who reaches this installation, so @default must not serve it`)
  })

  liveHttp(
    'a @default token is refused config.export and every capability grant with 403, not just one id',
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem
        const path = yield* Path.Path
        const dirs = yield* scratch
        // No `server.expose`: the installation's default, `@default`.
        yield* fs.writeFileString(
          path.join(dirs.home, 'config.json'),
          JSON.stringify({ server: { tokens: [{ token: 'secret:ME', participant: { id: 'me', kind: 'human' } }] } }),
        )
        const server = yield* startCli({ home: dirs.home, project: dirs.project, args: ['serve', '--port', '0'], env: { NOTRECODE_SECRET_ME: 'me-token' } })
        const url = yield* server.nextLine
        const post = (operation: string, body: Schema.Json) =>
          Effect.gen(function* () {
            const client = yield* HttpClient.HttpClient
            const response = yield* client.execute(
              HttpClientRequest.post(`${url}/invoke/${operation}`).pipe(
                HttpClientRequest.setHeader('authorization', 'Bearer me-token'),
                HttpClientRequest.bodyJsonUnsafe(body),
              ),
            )

            return { status: response.status, body: yield* response.json }
          })
        // These three were in no group, so a server that serves `@default` refused them from a local run instead of from a
        // token: the family is what a client may never reach, whichever member it names.
        const ownerCalls: ReadonlyArray<readonly [string, Schema.Json]> = [
          ['config.export', {}],
          ['capabilities.grant', { resource: 'thread:none', grantee: 'did:key:z6Mknone', operations: ['threads.get'] }],
          ['capabilities.accept', {}],
        ]
        for (const [operation, body] of ownerCalls) {
          const refused = yield* post(operation, body)
          assert.strictEqual(refused.status, 403, `${operation} on a @default token: ${JSON.stringify(refused.body)}`)
          assert.include(JSON.stringify(refused.body), 'server.expose', `the refusal of ${operation} says how to allow it`)
        }
        yield* server.stop
      }),
    // `notre serve` boots the whole CLI profile in this process, then three HTTP calls: over 2 s at load 30.
    120_000,
  )

  liveHttp(
    'a @default token is refused every device-management call with 403, not just one id',
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem
        const path = yield* Path.Path
        const dirs = yield* scratch
        // No `server.expose`: the installation's default, `@default`.
        yield* fs.writeFileString(
          path.join(dirs.home, 'config.json'),
          JSON.stringify({ server: { tokens: [{ token: 'secret:ME', participant: { id: 'me', kind: 'human' } }] } }),
        )
        const server = yield* startCli({ home: dirs.home, project: dirs.project, args: ['serve', '--port', '0'], env: { NOTRECODE_SECRET_ME: 'me-token' } })
        const url = yield* server.nextLine
        const post = (operation: string, body: Schema.Json) =>
          Effect.gen(function* () {
            const client = yield* HttpClient.HttpClient
            const response = yield* client.execute(
              HttpClientRequest.post(`${url}/invoke/${operation}`).pipe(
                HttpClientRequest.setHeader('authorization', 'Bearer me-token'),
                HttpClientRequest.bodyJsonUnsafe(body),
              ),
            )

            return { status: response.status, body: yield* response.json }
          })
        // Every owner-level call: revoking, pairing and confirming all change who may reach this installation. A token
        // that may read config must reach none of them, whichever one it names.
        const ownerCalls: ReadonlyArray<readonly [string, Schema.Json]> = [
          ['devices.pair', {}],
          ['devices.list', {}],
          ['devices.revoke', { id: 'dev_none', confirm: true }],
          ['devices.confirm', { id: 'dev_none', code: 'AAAA-AAAA' }],
          ['relay.status', {}],
          ['pairing.offer', { method: 'link', grant: { expose: ['@default'] }, ttlSeconds: 60 }],
          ['pairing.requests', {}],
          ['pairing.decide', { requestId: 'none', decide: 'approve' }],
        ]
        for (const [operation, body] of ownerCalls) {
          const refused = yield* post(operation, body)
          assert.strictEqual(refused.status, 403, `${operation} on a @default token: ${JSON.stringify(refused.body)}`)
          assert.include(JSON.stringify(refused.body), 'server.expose', `the refusal of ${operation} says how to allow it`)
        }
        yield* server.stop
      }),
    // `notre serve` boots the whole CLI profile in this process, then eight HTTP calls: over 2 s at load 30.
    120_000,
  )
})
