import * as NodeServices from '@effect/platform-node/NodeServices'
import { assert, describe, it } from '@effect/vitest'
import { makeKernel } from '@notrecode/kernel/kernel'
import { relayCryptoLayer, relayPlugin } from '@notrecode/relay'
import { pairDevice, PairingLinks } from '@notrecode/relay/client'
import { relayServe } from '@notrecode/relay/contracts'
import { serveRelay } from '@notrecode/relay/node'
import { SqlitePlatform } from '@notrecode/storage/platform-sqlite'
import { Deferred, Effect, Layer, Option, Path, type Scope, Stream } from 'effect'
import { Socket } from 'effect/socket'
import { type CliResult, runCliIn } from '@notrecode/cli-testing'
import { recordOutput } from '@notrecode/cli-testing/recording'
import { scratch } from '@notrecode/cli-testing/scratch'

const live = (name: string, test: () => Effect.Effect<void, unknown, NodeServices.NodeServices | Scope.Scope>, timeout?: number) =>
  it.live(name, () => test().pipe(Effect.scoped, Effect.provide(NodeServices.layer)), timeout)

describe('notre pair, notre devices, notre relay', () => {
  live(
    'enable the relay, print a pairing QR, a phone pairs through a real relay, list and revoke it: one recorded session',
    () =>
      Effect.gen(function* () {
        const path = yield* Path.Path
        const dirs = yield* scratch
        const relay = yield* serveRelay({})
        const transcript: Array<string> = []
        const notre = (args: ReadonlyArray<string>) =>
          Effect.gen(function* () {
            const result: CliResult = yield* runCliIn({ home: dirs.home, project: dirs.project, args })

            const rendered = result.failure === undefined ? result.output : `${result.output}error: ${result.failure.message}\nhint: ${result.failure.hint}\n`
            transcript.push(`$ notre ${args.join(' ')}\n${rendered}`)
            return result
          })

        const off = yield* notre(['pair'])
        assert.include(off.failure?.hint, 'notre plugins enable relay')
        assert.isTrue((yield* notre(['config', 'set', 'relay.enabled', 'true'])).success)
        assert.isTrue((yield* notre(['config', 'set', 'relay.url', relay.wsUrl])).success)
        assert.isTrue((yield* notre(['config', 'set', 'relay.appUrl', 'https://app.notrecode.test/'])).success)

        const paired = yield* notre(['pair', '--confirm'])
        assert.isTrue(paired.success, paired.output)
        assert.include(paired.stdout, '█')
        assert.include(paired.output, 'compare the 8-character code both screens show')
        const linkLine = paired.stdout.split('\n').find(line => line.startsWith('https://app.notrecode.test/#relay='))
        const link = PairingLinks.parse(linkLine ?? '')
        assert.isTrue(Option.isSome(link), paired.stdout)

        // What `notre serve` does: the installation (same home, same SQLite file) holds the relay connection; the phone pairs.
        const sqlite = yield* Layer.build(SqlitePlatform.node({ filename: `${dirs.home}/data/notrecode.sqlite` }))
        const kernel = yield* makeKernel([relayPlugin({ url: relay.wsUrl, appUrl: 'https://app.notrecode.test/' })]).pipe(Effect.provide(sqlite))
        const connected = yield* Deferred.make<void>()
        yield* kernel.stream(relayServe, {}).pipe(
          Stream.runForEach(event => (event._tag === 'Connected' ? Deferred.succeed(connected, undefined) : Effect.void)),
          Effect.forkScoped,
        )
        yield* Deferred.await(connected)
        const credentials = yield* pairDevice({ link: Option.getOrThrow(link), name: 'pixel' }).pipe(
          Effect.provide(Layer.mergeAll(Socket.layerWebSocketConstructorGlobal, relayCryptoLayer)),
        )

        // The device paired with --confirm shows a code and reaches nothing until the owner retypes it here.
        const waiting = yield* notre(['devices', 'list'])
        assert.include(waiting.stdout, 'awaiting confirmation')
        assert.include(waiting.stdout, `notre devices confirm ${credentials.deviceId}`)
        assert.include(waiting.stdout, credentials.sas)
        assert.isTrue((yield* notre(['devices', 'confirm', credentials.deviceId, '--code', credentials.sas])).success)

        const listed = yield* notre(['devices', 'list'])
        // One block per device: the id and its state, then the fields as `key value` lines (`notre devices list` prints a
        // person's block, never a tab-separated table).
        assert.match(listed.stdout, /^ {2}name +pixel$/mu)
        assert.match(listed.stdout, /^ {2}grants +@default$/mu)
        assert.include(listed.stdout, 'confirmed')
        const id = (listed.stdout.split('\n')[0] ?? '').split(' · ')[0] ?? ''
        const status = yield* notre(['relay', 'status'])
        assert.include(status.stdout, 'devices      1 paired')
        assert.isTrue((yield* notre(['devices', 'revoke', id, '--yes'])).success)
        assert.include((yield* notre(['devices', 'list', '--all'])).stdout, 'revoked ')

        yield* recordOutput({
          directory: path.resolve(import.meta.dirname, '..', 'artifacts'),
          name: 'relay-pair',
          command:
            'notre pair … (one session: enable the relay, pair a phone by QR for confirmation, compare its code, list, status, revoke; the QR block, which encodes the link, is left out of this recording)',
          text: transcript
            .join('\n')
            .split('\n')
            .filter(line => !/^[█▀▄ ]+$/u.test(line))
            .join('\n'),
          replace: [
            [dirs.root, '<tmp>'],
            // The link's single-use pairing secret never lands in a committed artifact (the QR printed above encodes the
            // same link; the recording is a sample from a throwaway loopback relay, whose pairing was consumed already).
            [Option.getOrThrow(link).secret, '<redacted>'],
            // The match code belongs to one throwaway handshake: the recording shows where it goes, not a live code.
            [credentials.sas, '<code>'],
            [credentials.deviceId, 'dev_<id>'],
            [relay.wsUrl.replace(/^ws:/, 'relay:'), 'relays://relay.example.com'],
            [relay.wsUrl, 'wss://relay.example.com'],
            [encodeURIComponent(relay.wsUrl), encodeURIComponent('wss://relay.example.com')],
            [id, 'dev_<id>'],
          ],
        })
      }),
    // Seven commands each boot a runtime on a temp home, plus a relay, an installation and a pairing handshake.
    30_000,
  )
})
