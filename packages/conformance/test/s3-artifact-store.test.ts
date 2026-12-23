import * as NodeServices from '@effect/platform-node/NodeServices'
import { assert, describe, it } from '@effect/vitest'
import { ArtifactStore } from '@notrecode/artifacts'
import { s3TargetOf } from '@notrecode/artifacts/options'
import { s3ArtifactStore } from '@notrecode/artifacts/s3-store'
import { s3Server, testCredentials, testCrypto } from '@notrecode/artifacts-test/s3-server'
import { Context, Effect, Layer } from 'effect'
import { FetchHttpClient } from 'effect/http'
import { adapterFailures, artifactStoreConformance } from '../src/adapters/index.ts'

const services = Layer.mergeAll(NodeServices.layer, FetchHttpClient.layer, testCrypto)

/** The S3 store as an installation's settings resolve it, against the server the test started. */
const storeOf = (server: { readonly endpoint: string }) => {
  const target = s3TargetOf(
    {
      endpoint: server.endpoint,
      bucket: 'artifacts',
      prefix: 'test/',
      // The test server signs in the R2 region; a real AWS bucket signs `us-east-1`.
      region: 'auto',
      accessKeyId: 'secret:S3_ACCESS_KEY_ID',
      secretAccessKey: 'secret:S3_SECRET_ACCESS_KEY',
    },
    's3',
  )
  if (target === undefined) return assert.fail('the endpoint is set, so a target resolves')
  return Layer.build(s3ArtifactStore({ ...target, credentials: Effect.succeed(testCredentials) })).pipe(
    Effect.map(context => Context.get(context, ArtifactStore)),
  )
}

describe('S3 artifact store', () => {
  it.live(
    'the 6-case artifact store suite passes against a real S3-compatible server it starts',
    () =>
      Effect.gen(function* () {
        const server = yield* s3Server(testCredentials)
        const report = yield* artifactStoreConformance({
          implementations: [{ name: 's3', make: storeOf(server) }],
        })
        assert.deepStrictEqual(adapterFailures(report), [], `${report.suite} implementations diverge`)
        assert.strictEqual(report.cases.length, 6)
        assert.isAbove(server.objects.size, 0, 'the suite wrote through the wire')
        assert.isTrue(
          server.requests.every(request => request.payloadHash.length === 64),
          'every request signed a payload hash',
        )
        assert.isTrue(
          server.requests.every(request => request.path.startsWith('/artifacts/test/')),
          'the bucket and the prefix the settings name are in every path',
        )
      }).pipe(Effect.scoped, Effect.provide(services)),
    // A real loopback socket, several HTTP round trips per case and a WebCrypto signature each; the margin is for loaded CI.
    15_000,
  )
})
