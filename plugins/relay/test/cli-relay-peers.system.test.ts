import * as NodeServices from '@effect/platform-node/NodeServices'
import { assert, describe, it } from '@effect/vitest'
import { makeKernel } from '@notrecode/kernel/kernel'
import { relayPlugin } from '@notrecode/relay'
import { relayServe } from '@notrecode/relay/contracts'
import { serveRelay } from '@notrecode/relay/node'
import { SqlitePlatform } from '@notrecode/storage/platform-sqlite'
import { Deferred, Effect, FileSystem, Layer, Path, Stream } from 'effect'
import { type CliResult, runCliIn } from '@notrecode/cli-testing'
import { recordOutput } from '@notrecode/cli-testing/recording'
import { scratch } from '@notrecode/cli-testing/scratch'

describe('notre devices pair --peer, notre relay pair', () => {
  it.live(
    'two installations with no public URL pair through a real relay from the CLI; each sees the other by did',
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem
        const path = yield* Path.Path
        const b = yield* scratch
        const aHome = path.join(b.root, 'home-a')
        yield* fs.makeDirectory(aHome, { recursive: true })
        const relay = yield* serveRelay({})
        const transcript: Array<string> = []
        const notre = (who: 'A' | 'B', args: ReadonlyArray<string>) =>
          Effect.gen(function* () {
            const result: CliResult = yield* runCliIn({ home: who === 'A' ? aHome : b.home, project: b.project, args })

            const rendered = result.failure === undefined ? result.output : `${result.output}error: ${result.failure.message}\nhint: ${result.failure.hint}\n`
            transcript.push(`[${who}] $ notre ${args.join(' ')}\n${rendered}`)
            return result
          })

        for (const who of ['A', 'B'] as const) assert.isTrue((yield* notre(who, ['config', 'set', 'relay.enabled', 'true'])).success)
        assert.isTrue((yield* notre('B', ['config', 'set', 'relay.url', relay.wsUrl])).success)

        // What `notre serve` does on B: hold the relay connection on B's database.
        const sqlite = yield* Layer.build(SqlitePlatform.node({ filename: path.join(b.home, 'data', 'notrecode.sqlite') }))
        const kernel = yield* makeKernel([relayPlugin({ url: relay.wsUrl })]).pipe(Effect.provide(sqlite))
        const connected = yield* Deferred.make<void>()
        yield* kernel.stream(relayServe, {}).pipe(
          Stream.runForEach(event => (event._tag === 'Connected' ? Deferred.succeed(connected, undefined) : Effect.void)),
          Effect.forkScoped,
        )
        yield* Deferred.await(connected)

        const status = yield* notre('B', ['relay', 'status'])
        const peerUrl = /peer url\s+(\S+)/.exec(status.stdout)?.[1] ?? ''
        assert.match(peerUrl, /^relay:\/\/127\.0\.0\.1:\d+\/v1\/rendezvous\/[A-Za-z0-9_-]+\/did:key:z/)

        const pairing = yield* notre('B', ['devices', 'pair', '--peer', '--json'])
        assert.isTrue(pairing.success, pairing.output)
        const link = /"link":\s*"([^"]+)"/.exec(pairing.stdout)?.[1] ?? ''
        assert.match(link, /^notre-relay-pair:#relay=/)

        const paired = yield* notre('A', ['relay', 'pair', '--link', link, '--name', 'laptop-a'])
        assert.isTrue(paired.success, paired.output)
        assert.include(paired.stdout, peerUrl, 'A learns the URL to federate with B at')

        const aId = yield* notre('A', ['relay', 'status'])
        const aDid = /did:key:z[1-9A-HJ-NP-Za-km-z]+/.exec(aId.stdout)?.[0] ?? 'missing'
        const listed = yield* notre('B', ['devices', 'list'])
        assert.match(listed.stdout, /^ {2}name +laptop-a$/mu, 'B lists A by the name the pairing gave it')
        const devices = yield* notre('B', ['devices', 'list', '--json'])
        assert.include(devices.stdout, aDid, "B lists A by A's installation did")

        yield* recordOutput({
          directory: path.resolve(import.meta.dirname, '..', 'artifacts'),
          name: 'relay-peers-pair',
          command: 'notre devices pair --peer / notre relay pair (two installations, one relay, no public URL)',
          // The pairing secret is spent, but a recording never carries one; the QR encodes the same link.
          text: transcript.join('\n').replace(/"qr": "[^"]*"/u, '"qr": "<terminal QR code of the link>"'),
          replace: [
            [/sk=([A-Za-z0-9_-]+)/.exec(link)?.[1] ?? 'none', '<one-time secret>'],
            [b.root, '<tmp>'],
            [relay.wsUrl, 'ws://relay.example.com'],
            [encodeURIComponent(relay.wsUrl), encodeURIComponent('ws://relay.example.com')],
            [relay.wsUrl.replace(/^ws:/, 'relay:'), 'relay://relay.example.com'],
          ],
        })
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
    // Nine commands each boot a runtime on a temp home, plus a relay, an installation and a pairing handshake.
    30_000,
  )
})
