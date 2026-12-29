import * as NodeServices from '@effect/platform-node/NodeServices'
import { assert, it } from '@effect/vitest'
import { Effect, FileSystem, Ref } from 'effect'
import { FetchHttpClient } from 'effect/http'
import { sharedClient } from '../src/client.ts'

it.effect('checks the origin before looking up the installation token', () =>
  Effect.gen(function* () {
    const directory = yield* (yield* FileSystem.FileSystem).makeTempDirectoryScoped()
    const reads = yield* Ref.make(0)
    const client = sharedClient(directory, () => Ref.update(reads, n => n + 1).pipe(Effect.andThen(Effect.fail('stop before transport'))))
    const connect = (address: string) => Effect.isFailure(client.connect({ address, workspace: 'sample', alias: 'secret:TEST' }))
    for (const address of ['http://work.example', 'http://localhost.example', 'ftp://localhost', 'https://work.example/path'])
      assert.isTrue(yield* connect(address))
    assert.strictEqual(yield* Ref.get(reads), 0)
    for (const address of ['https://work.example', 'http://localhost:9000', 'http://127.0.0.1', 'http://[::1]']) assert.isTrue(yield* connect(address))
    assert.strictEqual(yield* Ref.get(reads), 4)
  }).pipe(Effect.scoped, Effect.provide(NodeServices.layer), Effect.provide(FetchHttpClient.layer)),
)
