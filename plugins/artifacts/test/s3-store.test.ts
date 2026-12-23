import * as NodeServices from '@effect/platform-node/NodeServices'
import { assert, describe, it } from '@effect/vitest'
import { SqlitePlatform } from '@notrecode/storage/platform-sqlite'
import { Context, Effect, Exit, Layer, Redacted, Schema } from 'effect'
import { FetchHttpClient } from 'effect/http'
import { ArtifactStore } from '../src/blob-store.ts'
import { ArtifactsOptions, type S3Options, s3TargetOf } from '../src/options.ts'
import { artifactsPlugin } from '../src/plugin.ts'
import { s3ArtifactStore, s3ObjectUrl } from '../src/s3-store.ts'
import { testCredentials as credentials, testCrypto as crypto, s3Server } from './s3-server.ts'

const services = Layer.mergeAll(NodeServices.layer, FetchHttpClient.layer, crypto)

const key = `sha256:${'ab'.repeat(32)}`

const hex = 'ab'.repeat(32)

const FailureShape = Schema.Struct({ _tag: Schema.String, hint: Schema.String, message: Schema.String })

/** The typed failure of an exit, decoded so a test reads real fields instead of casting `unknown`. */
const failureOf = (exit: Exit.Exit<unknown, unknown>) => {
  if (Exit.isSuccess(exit)) return assert.fail('expected a failure')
  const reason = exit.cause.reasons.find(reason => reason._tag === 'Fail')
  if (reason?._tag !== 'Fail') return assert.fail('expected a typed failure')
  return Schema.decodeUnknownSync(FailureShape)(reason.error)
}

/** The bucket settings a `store: 's3'` installation writes, resolved the way the plugin resolves them. */
const settingsOf = (server: { readonly endpoint: string }, block: S3Options) => {
  const target = s3TargetOf({ ...block, endpoint: server.endpoint }, 's3')
  if (target === undefined) return assert.fail('the endpoint is set, so a target resolves')
  return target
}

const bucketSettings = {
  bucket: 'artifacts',
  prefix: 'test/',
  // The test server signs in the R2 region; a real AWS bucket signs `us-east-1` (see the target test below).
  region: 'auto',
  accessKeyId: 'secret:S3_ACCESS_KEY_ID',
  secretAccessKey: 'secret:S3_SECRET_ACCESS_KEY',
} as const

const storeOf = (server: { readonly endpoint: string }, secretAccessKey: string, block: S3Options = bucketSettings) =>
  Layer.build(
    s3ArtifactStore({
      ...settingsOf(server, block),
      credentials: Effect.succeed({ ...credentials, secretAccessKey }),
    }),
  ).pipe(Effect.map(context => Context.get(context, ArtifactStore)))

describe('S3 artifact store', () => {
  it.live(
    'a wrong secret is refused by the server and surfaces as a BlobStoreFailure without leaking it',
    () =>
      Effect.gen(function* () {
        const server = yield* s3Server(credentials)
        const store = yield* storeOf(server, 'the-wrong-secret')
        const failure = yield* Effect.flip(store.write(key, Uint8Array.of(1, 2, 3)))
        assert.strictEqual(failure._tag, 'BlobStoreFailure')
        assert.strictEqual(failure.operation, 'write')
        assert.strictEqual(failure.key, key)
        assert.include(failure.message, '403')
        assert.notInclude(failure.message, 'the-wrong-secret')
        assert.notInclude(failure.message, credentials.secretAccessKey)
        assert.strictEqual(server.objects.size, 0)
      }).pipe(Effect.scoped, Effect.provide(services)),
    15_000,
  )

  it.live(
    'the region is signed: a target in another region is refused by a server signing auto',
    () =>
      Effect.gen(function* () {
        const server = yield* s3Server(credentials)
        const store = yield* storeOf(server, credentials.secretAccessKey, { ...bucketSettings, region: 'eu-west-3' })
        const failure = yield* Effect.flip(store.write(key, Uint8Array.of(1, 2, 3)))
        assert.strictEqual(failure._tag, 'BlobStoreFailure')
        assert.include(failure.message, '403')
        assert.strictEqual(server.objects.size, 0)
      }).pipe(Effect.scoped, Effect.provide(services)),
    15_000,
  )
})

describe('S3 addressing', () => {
  const target = { endpoint: 'http://127.0.0.1:9000', region: 'us-east-1', bucket: 'artifacts', prefix: 'test/', pathStyle: true }

  it.effect('path style puts the bucket in the path, and turning it off puts the bucket in the host', () =>
    Effect.sync(() => {
      assert.strictEqual(s3ObjectUrl(target, key), `http://127.0.0.1:9000/artifacts/test/${hex}`)
      assert.strictEqual(s3ObjectUrl({ ...target, pathStyle: false }, key), `http://artifacts.127.0.0.1:9000/test/${hex}`)
      assert.strictEqual(s3ObjectUrl({ ...target, endpoint: 'https://s3.example.com/' }, key), `https://s3.example.com/artifacts/test/${hex}`)
    }),
  )

  it.effect('an S3 target defaults its region to us-east-1, its prefix to artifacts/ and path style on', () =>
    Effect.sync(() => {
      assert.deepStrictEqual(
        s3TargetOf({ bucket: 'artifacts', endpoint: 'http://127.0.0.1:9000/', accessKeyId: 'secret:A', secretAccessKey: 'secret:B' }, 's3'),
        { endpoint: 'http://127.0.0.1:9000', region: 'us-east-1', bucket: 'artifacts', prefix: 'artifacts/', pathStyle: true },
      )
      assert.isUndefined(
        s3TargetOf({ bucket: 'artifacts', accessKeyId: 'secret:A', secretAccessKey: 'secret:B' }, 's3'),
        'a generic S3 store names its endpoint: there is no default host to guess',
      )
    }),
  )
})

const s3Config = {
  endpoint: 'http://127.0.0.1:9000',
  region: 'eu-west-3',
  bucket: 'artifacts',
  pathStyle: true,
  accessKeyId: 'secret:S3_ACCESS_KEY_ID',
  secretAccessKey: 'secret:S3_SECRET_ACCESS_KEY',
} as const

const r2Config = {
  accountId: '0123456789abcdef0123456789abcdef',
  bucket: 'artifacts',
  accessKeyId: 'secret:R2_ACCESS_KEY_ID',
  secretAccessKey: 'secret:R2_SECRET_ACCESS_KEY',
} as const

describe('S3 configuration', () => {
  it.live('a store of s3 without its settings, or without a secret resolver, fails setup with the configuration hint', () =>
    Effect.gen(function* () {
      const missing = failureOf(yield* Effect.exit(Effect.scoped(artifactsPlugin({ root: '/tmp/artifacts-s3-test', store: 's3' }).setup)))
      assert.strictEqual(missing._tag, 'ArtifactStorageFailure')
      assert.include(missing.hint, 'plugins.builtin.artifacts.config.s3')
      assert.include(missing.hint, 'NOTRECODE_SECRET_<ALIAS>')

      const noResolver = failureOf(yield* Effect.exit(Effect.scoped(artifactsPlugin({ root: '/tmp/artifacts-s3-test', store: 's3', s3: s3Config }).setup)))
      assert.strictEqual(noResolver._tag, 'ArtifactStorageFailure')
      assert.include(noResolver.hint, 'plugins.builtin.artifacts.config.s3')

      const noEndpoint = failureOf(
        yield* Effect.exit(
          Effect.scoped(
            artifactsPlugin({
              root: '/tmp/artifacts-s3-test',
              store: 's3',
              s3: { bucket: 'artifacts', accessKeyId: 'secret:A', secretAccessKey: 'secret:B' },
              resolveSecret: () => Effect.fail({ message: 'not set in this test' }),
            }).setup,
          ),
        ),
      )
      assert.strictEqual(noEndpoint._tag, 'ArtifactStorageFailure')
      assert.include(noEndpoint.message, 's3.endpoint')
    }).pipe(Effect.provide(Layer.mergeAll(NodeServices.layer, SqlitePlatform.node({ filename: ':memory:' })))),
  )

  it.live('resolves both credentials as secret: references, and the schema refuses a raw credential', () =>
    Effect.gen(function* () {
      const refs: Array<string> = []
      const exit = yield* Effect.exit(
        Effect.scoped(
          artifactsPlugin({
            root: '/tmp/artifacts-s3-test-2',
            store: 's3',
            s3: s3Config,
            resolveSecret: ref => {
              refs.push(ref)
              return Effect.fail({ message: 'not set in this test' })
            },
          }).setup,
        ),
      )
      assert.deepStrictEqual(refs, ['secret:S3_ACCESS_KEY_ID', 'secret:S3_SECRET_ACCESS_KEY'])
      const error = failureOf(exit)
      assert.strictEqual(error._tag, 'ArtifactStorageFailure')
      assert.include(error.hint, 'NOTRECODE_SECRET_S3_ACCESS_KEY_ID')

      const raw = yield* Effect.exit(Schema.decodeUnknownEffect(ArtifactsOptions)({ store: 's3', s3: { ...s3Config, accessKeyId: 'the-key-itself' } }))
      assert.isTrue(Exit.isFailure(raw), 'a raw access key id is refused: config only takes secret: references')
    }).pipe(Effect.provide(Layer.mergeAll(NodeServices.layer, SqlitePlatform.node({ filename: ':memory:' })))),
  )

  it.live('a store of s3 with both references resolved builds the store, never touching the network at setup', () =>
    Effect.gen(function* () {
      const refs: Array<string> = []
      const exit = yield* Effect.exit(
        Effect.scoped(
          artifactsPlugin({
            root: '/tmp/artifacts-s3-test-3',
            store: 's3',
            s3: s3Config,
            resolveSecret: ref => {
              refs.push(ref)
              return Effect.succeed(Redacted.make(ref))
            },
          }).setup,
        ),
      )
      assert.deepStrictEqual(refs, ['secret:S3_ACCESS_KEY_ID', 'secret:S3_SECRET_ACCESS_KEY'])
      assert.isTrue(Exit.isSuccess(exit), 'the pair resolved, so the S3 layer builds without a request')
    }).pipe(Effect.provide(Layer.mergeAll(NodeServices.layer, SqlitePlatform.node({ filename: ':memory:' })))),
  )

  it.live('an R2 config still decodes, and it is the S3 preset: region auto and the account endpoint', () =>
    Effect.gen(function* () {
      const decoded = yield* Schema.decodeUnknownEffect(ArtifactsOptions)({ store: 'r2', r2: r2Config })
      assert.strictEqual(decoded.store, 'r2')
      if (decoded.r2 === undefined) return assert.fail('the r2 preset block decodes')
      assert.deepStrictEqual(s3TargetOf(decoded.r2, 'r2'), {
        endpoint: 'https://0123456789abcdef0123456789abcdef.r2.cloudflarestorage.com',
        region: 'auto',
        bucket: 'artifacts',
        prefix: 'artifacts/',
        pathStyle: true,
      })
      const preset = s3TargetOf(decoded.r2, 'r2')
      if (preset === undefined) return assert.fail('the account id gives an endpoint')
      assert.strictEqual(s3ObjectUrl(preset, key), `https://0123456789abcdef0123456789abcdef.r2.cloudflarestorage.com/artifacts/artifacts/${hex}`)

      const withEndpoint = yield* Schema.decodeUnknownEffect(ArtifactsOptions)({
        store: 'r2',
        r2: { ...r2Config, endpoint: 'http://127.0.0.1:9000' },
      })
      if (withEndpoint.r2 === undefined) return assert.fail('the r2 preset block decodes')
      assert.strictEqual(s3TargetOf(withEndpoint.r2, 'r2')?.endpoint, 'http://127.0.0.1:9000', 'an explicit endpoint wins over the account URL')
    }),
  )
})
