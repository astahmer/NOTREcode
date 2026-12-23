import * as NodeServices from '@effect/platform-node/NodeServices'
import { assert, describe, it } from '@effect/vitest'
import { PairingLinks, type PairingLink } from '@notrecode/relay/client'
import { SqlitePlatform } from '@notrecode/storage/platform-sqlite'
import { Effect, FileSystem, Layer, Option, Path } from 'effect'
import { SqlClient } from 'effect/sql'
import { scratch, type Scratch } from '@notrecode/cli-testing/scratch'
import { notre, parityRecorder, remoteParity } from './parity.ts'

/**
 * Batch B5 of the remote-command plan (VISION §10.5): the relay commands (`pair`, `devices list|revoke|self|confirm`,
 * `relay status`). They stay hand-written, so this file holds two recordings: the transcript they printed before they
 * learned `--remote-url` (recorded with `NOTRECODE_RENDER_BASELINE=1`, kept under `artifacts/render-parity/`), and the
 * same commands run locally and with `--remote-url` against one `notre serve`.
 */

/**
 * One installation with the relay on: the commands under test boot the relay plugin, which is disabled by default
 * (it dials out to a third party). The url is never dialed by these commands: pairing mints a link, it does not connect.
 */
const relayOn = {
  plugins: { builtin: { relay: { enabled: true, config: { url: 'wss://relay.example.test', appUrl: 'https://app.example.test/' } } } },
}

const writeHomeConfig = (dirs: Scratch) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem
    const path = yield* Path.Path
    yield* fs.writeFileString(path.join(dirs.home, 'config.json'), JSON.stringify(relayOn, null, 2))
  })

/**
 * Three devices in the installation's own sqlite file, with fixed timestamps so a recorded transcript stays stable: a
 * confirmed phone, one waiting for its match code, and one revoked phone. `deviceLine` prints no creation time, so only
 * the last-seen, expiry and revocation stamps are pinned here.
 */
const devices: ReadonlyArray<string> = [
  `('dev_a', 'did:key:zConfirmed', 'pixel', 'hash-a', '["@default"]', NULL, 0, 1700000000000, NULL, 1700000000000, 1700000300000, NULL)`,
  `('dev_waiting', 'did:key:zWaiting', 'pixel-waiting', 'hash-w', '["@default","@ui"]', 1800000000000, 1, NULL, 'ABCD-EFGH', 1700000100000, NULL, NULL)`,
  `('dev_revoked', 'did:key:zRevoked', 'old-phone', 'hash-r', '["@default"]', 1750000000000, 0, 1700000200000, NULL, 1700000200000, 1700000400000, 1710000000000)`,
]

/** The sqlite file the runtime uses, seeded after one command booted the relay plugin's migrations. */
const seedDevices = (dirs: Scratch) =>
  Effect.gen(function* () {
    const path = yield* Path.Path
    const sqlite = yield* Layer.build(SqlitePlatform.node({ filename: path.join(dirs.home, 'data', 'notrecode.sqlite') }))
    yield* Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient
      for (const row of devices)
        yield* sql.unsafe(
          `INSERT INTO relay_devices (id, did, name, token_hash, expose, expires_at, approve, confirmed_at, sas, created_at, last_seen_at, revoked_at) VALUES ${row}`,
        )
    }).pipe(Effect.provide(sqlite))
  })

/** `devices.confirm` admits `dev_waiting`, so a parity run puts the waiting state back before the second call. */
const reseedWaiting = (dirs: Scratch) =>
  Effect.gen(function* () {
    const path = yield* Path.Path
    const sqlite = yield* Layer.build(SqlitePlatform.node({ filename: path.join(dirs.home, 'data', 'notrecode.sqlite') }))
    yield* Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient
      yield* sql.unsafe(`UPDATE relay_devices SET confirmed_at = NULL, sas = 'ABCD-EFGH' WHERE id = 'dev_waiting'`)
    }).pipe(Effect.provide(sqlite))
  })

/**
 * The baseline cases: what the hand-written commands printed before they learned `--remote-url`. Ids and fixed
 * timestamps only, plus the failure paths (no such device, a wrong match code, a prompt nobody can answer).
 */
const cases: ReadonlyArray<{ readonly name: string; readonly args: ReadonlyArray<string> }> = [
  { name: 'b5-devices-list', args: ['devices', 'list'] },
  { name: 'b5-devices-list-all', args: ['devices', 'list', '--all'] },
  { name: 'b5-devices-confirm-missing', args: ['devices', 'confirm', 'dev_nope', '--code', 'AAAA-AAAA'] },
  { name: 'b5-devices-confirm-wrong-code', args: ['devices', 'confirm', 'dev_waiting', '--code', 'ZZZZ-ZZZZ'] },
  { name: 'b5-devices-confirm', args: ['devices', 'confirm', 'dev_waiting', '--code', 'ABCD-EFGH'] },
  { name: 'b5-devices-revoke-unconfirmed', args: ['devices', 'revoke', 'dev_a'] },
  { name: 'b5-devices-revoke-missing', args: ['devices', 'revoke', 'dev_nope', '--yes'] },
  // Already revoked: its stamp is the one seeded above, so the line is reproducible.
  { name: 'b5-devices-revoke', args: ['devices', 'revoke', 'dev_revoked', '--yes'] },
  { name: 'b5-devices-self', args: ['devices', 'self'] },
  { name: 'b5-devices-self-revoke-unconfirmed', args: ['devices', 'self', '--revoke'] },
  { name: 'b5-devices-self-revoke', args: ['devices', 'self', '--revoke', '--yes'] },
  // `pair` succeeds with a fresh link and secret each run, so only its refusals are reproducible transcripts; the
  // success path is checked as a shape below.
  { name: 'b5-pair-scope-conflict', args: ['pair', '--scope', 'ui', '--expose', '@default'] },
  { name: 'b5-pair-expires-invalid', args: ['pair', '--expires', 'bogus'] },
]

describe('the relay commands print their recorded baseline', () => {
  it.live(
    'every command this batch made remote still prints what it printed before',
    () =>
      Effect.gen(function* () {
        const dirs = yield* scratch
        yield* writeHomeConfig(dirs)
        assert.isTrue((yield* notre(dirs, ['devices', 'list'])).success)
        yield* seedDevices(dirs)
        const parity = yield* parityRecorder(dirs)
        for (const each of cases) yield* parity.check(each.name, each.args)
        assert.deepStrictEqual(parity.mismatches, [])
        // `relay status` names the installation did:key this home generated, so its transcript cannot be a baseline,
        // only its shape can. The connection line says this one-shot command holds no relay connection.
        const status = yield* notre(dirs, ['relay', 'status'])
        assert.isTrue(status.success, status.output)
        assert.match(
          status.stdout,
          /^relay {8}wss:\/\/relay\.example\.test\nrendezvous {3}[A-Za-z0-9_-]+\ninstallation did:key:z[0-9A-Za-z]+\npeer url {5}relays:\/\//u,
        )
        assert.include(status.stdout, 'devices      2 paired, 0 pairing link(s) open')
        assert.include(status.stdout, 'connection   held by `notre serve`, not this command')
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
    // Fourteen in-process boots of the CLI profile, one sqlite seed and one status read: over 2 s at load 30.
    120_000,
  )
})

/** The token `remoteParity` writes into `server.tokens`, resolved server-side from this environment variable. */
const tokenEnv = { NOTRECODE_SECRET_ME: 'me-token' }

describe('the relay commands reach a running `notre serve`', () => {
  it.live(
    'local and --remote-url agree, and the server answers for the caller its token names',
    () =>
      Effect.gen(function* () {
        const dirs = yield* scratch
        yield* writeHomeConfig(dirs)
        assert.isTrue((yield* notre(dirs, ['devices', 'list'])).success)
        yield* seedDevices(dirs)
        const parity = yield* remoteParity(dirs, { expose: ['@default', '@admin'] })
        const check = parity.check

        yield* check('b5-devices-list', ['devices', 'list'])
        yield* check('b5-devices-list-all', ['devices', 'list', '--all'])
        yield* check('b5-devices-confirm-missing', ['devices', 'confirm', 'dev_nope', '--code', 'AAAA-AAAA'])
        yield* check('b5-devices-confirm-wrong-code', ['devices', 'confirm', 'dev_waiting', '--code', 'ZZZZ-ZZZZ'])

        // Confirming admits the device, so the waiting state goes back between the local call and the server's.
        const confirming: ReadonlyArray<string> = ['devices', 'confirm', 'dev_waiting', '--code', 'ABCD-EFGH']
        const localConfirm = yield* notre(dirs, confirming)
        yield* reseedWaiting(dirs)
        const remoteConfirm = yield* notre(dirs, [...confirming, '--remote-url', parity.url], tokenEnv)
        assert.isTrue(localConfirm.success, localConfirm.output)
        assert.isTrue(remoteConfirm.success, remoteConfirm.output)
        assert.strictEqual(remoteConfirm.output, localConfirm.output)

        yield* check('b5-devices-revoke-unconfirmed', ['devices', 'revoke', 'dev_a'])
        // Revoking keeps the first stamp (COALESCE), so the two calls print the same line and the seeded order holds.
        yield* check('b5-devices-revoke', ['devices', 'revoke', 'dev_a', '--yes'])
        yield* check('b5-devices-revoke-missing', ['devices', 'revoke', 'dev_nope', '--yes'])

        // `devices self` answers for whoever calls: locally that is this process, over the wire it is the participant the
        // token names (`me`), never the server itself and never one of the paired devices seeded above.
        const localSelf = yield* notre(dirs, ['devices', 'self'])
        const remoteSelf = yield* notre(dirs, ['devices', 'self', '--remote-url', parity.url], tokenEnv)
        assert.isFalse(localSelf.success, localSelf.output)
        assert.include(localSelf.failure?.message ?? '', 'local is not a paired device')
        assert.isFalse(remoteSelf.success, remoteSelf.output)
        assert.include(remoteSelf.failure?.message ?? '', 'me is not a paired device')
        assert.strictEqual(remoteSelf.stdout, '')

        // `relay status` describes the process that answers: a one-shot command holds no connection, the server may.
        const localStatus = yield* notre(dirs, ['relay', 'status'])
        const remoteStatus = yield* notre(dirs, ['relay', 'status', '--remote-url', parity.url], tokenEnv)
        assert.isTrue(localStatus.success, localStatus.output)
        assert.isTrue(remoteStatus.success, remoteStatus.output)
        // Everything but the connection line is the installation's state, which both calls read from one home.
        const linesOf = (result: { readonly stdout: string }) => result.stdout.trim().split('\n')
        const connectionLine = (lines: ReadonlyArray<string>) => lines.find(line => line.startsWith('connection')) ?? ''
        const [localLines, remoteLines] = [linesOf(localStatus), linesOf(remoteStatus)]
        assert.deepStrictEqual(
          remoteLines.filter(line => !line.startsWith('connection')),
          localLines.filter(line => !line.startsWith('connection')),
        )
        assert.strictEqual(connectionLine(localLines), 'connection   held by `notre serve`, not this command')
        assert.match(connectionLine(remoteLines), /^connection {3}(connecting|connected|reconnecting)$/u)

        // `pair` mints one-time state, so its two runs differ by pairing id and secret; the installation and rendezvous
        // it names must not. Both render the QR here, on this machine: a server cannot draw a terminal.
        const pairRun = (extra: ReadonlyArray<string>, env: Readonly<Record<string, string>>) => notre(dirs, ['pair', ...extra], env)
        const pairs = [
          ['local', yield* pairRun([], {})],
          ['remote', yield* pairRun(['--remote-url', parity.url], tokenEnv)],
        ] as const
        const links: Array<PairingLink> = []
        for (const [side, result] of pairs) {
          assert.isTrue(result.success, `${side} pair: ${result.output}`)
          const lines = result.stdout.split('\n')
          assert.include(lines[0] ?? '', '█', `${side} pair draws the QR on this machine`)
          const linkLine = lines.find(line => line.startsWith('https://app.example.test/#')) ?? ''
          assert.isTrue(linkLine.length > 0, `${side} pair: ${result.stdout}`)
          const link = PairingLinks.parse(linkLine)
          assert.isTrue(Option.isSome(link), `${side} pair link: ${linkLine}`)
          links.push(Option.getOrThrow(link))
          assert.include(result.output, 'grants @default', `${side} pair`)
          assert.include(result.output, 'Keep `notre serve` running', `${side} pair`)
        }
        const [localLink, remoteLink] = links
        assert.isDefined(localLink)
        assert.isDefined(remoteLink)
        assert.strictEqual(localLink?.relay, remoteLink?.relay)
        assert.strictEqual(localLink?.rendezvous, remoteLink?.rendezvous)
        assert.strictEqual(localLink?.installation, remoteLink?.installation)

        assert.deepStrictEqual(parity.mismatches, [])
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
    // `notre serve` plus two full CLI profiles per compared case and two pairing runs: over 2 s at load 30.
    120_000,
  )
})
