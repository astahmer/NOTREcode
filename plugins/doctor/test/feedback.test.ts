import { assert, describe, it } from '@effect/vitest'
import { Kernel } from '@notrecode/kernel/kernel-service'
import { notrecodeVersion } from '@notrecode/runtime-contracts/build-stamp'
import { InstallationFeedback, installationFeedback } from '@notrecode/runtime-contracts/doctor'
import { local, type ProfileOptions, type Runtime } from '@notrecode/runtime'
import { Effect, FileSystem, Layer, Path, Schema } from 'effect'
import { environment, platform, scratch } from './harness.ts'

/** One process lifetime on `home`, as an entry point runs it: `use` runs inside the runtime layer, closed when it ends. */
const session = <A, E>(options: {
  readonly home: string
  readonly profile?: ProfileOptions
  readonly env?: Readonly<Record<string, string>>
  readonly use: Effect.Effect<A, E, Kernel | Runtime>
}) => options.use.pipe(Effect.provide(local(options.profile).pipe(Layer.provide(environment({ NOTRECODE_HOME: options.home, ...options.env })))))

const Bundle = Schema.Struct({
  format: Schema.Literal('notrecode.feedback'),
  version: Schema.Literal(1),
  generatedAt: Schema.String,
  category: Schema.optionalKey(Schema.String),
  notrecode: Schema.Struct({ version: Schema.String, commit: Schema.NullOr(Schema.String) }),
  runtime: Schema.Struct({ profile: Schema.String, home: Schema.String }),
  doctor: Schema.Struct({ worst: Schema.String, findings: Schema.Array(Schema.Struct({ check: Schema.String })) }),
  logs: Schema.Array(
    Schema.Struct({
      file: Schema.String,
      bytes: Schema.Int,
      truncated: Schema.Boolean,
      text: Schema.String,
    }),
  ),
})
const decodeBundle = Schema.decodeUnknownSync(Schema.fromJsonString(Bundle))

describe('installation.feedback', () => {
  it('is a mutation that says it runs only when asked and never sends anything', () => {
    assert.strictEqual(installationFeedback.id, 'installation.feedback')
    assert.strictEqual(installationFeedback.kind, 'mutation')
    assert.include(installationFeedback.description ?? '', 'Runs only when the person asked.')
    assert.include(installationFeedback.description ?? '', 'Never uploads or sends anything')
  })

  it.live(
    'writes a local diagnostic bundle with the doctor report, version and redacted logs, and never reuses a path',
    () =>
      Effect.gen(function* () {
        const dirs = yield* scratch
        const fs = yield* FileSystem.FileSystem
        const path = yield* Path.Path
        const secret = 'sk-ant-0123456789abcdef0123456789abcdef'
        const log = `served on 7340\napi key: ${secret}\n`
        yield* fs.makeDirectory(path.join(dirs.home, 'logs'), { recursive: true })
        yield* fs.writeFileString(path.join(dirs.home, 'logs', 'serve.log'), log)
        yield* session({
          home: dirs.home,
          profile: { project: dirs.project, pluginLoad: 'off' },
          use: Effect.gen(function* () {
            const kernel = yield* Kernel
            const first = Schema.decodeUnknownSync(InstallationFeedback)(yield* kernel.invokeEncoded('installation.feedback', {}))
            const second = Schema.decodeUnknownSync(InstallationFeedback)(yield* kernel.invokeEncoded('installation.feedback', { category: 'bug' }))
            assert.isTrue(first.path.startsWith(path.join(dirs.home, 'feedback', 'notrecode-diagnostics-')))
            assert.notStrictEqual(first.path, second.path, 'two bundles never collide')
            assert.isTrue(yield* fs.exists(first.path))
            assert.isAbove(first.bytes, 0)
            const text = yield* fs.readFileString(first.path)
            assert.strictEqual(new TextEncoder().encode(text).length, first.bytes)
            assert.notInclude(text, secret, 'a credential in a log tail is redacted')
            assert.include(text, '[REDACTED:api-key]')
            const bundle = decodeBundle(text)
            assert.isUndefined(bundle.category, 'a report without a category keeps the bundle as it was')
            const categorized = decodeBundle(yield* fs.readFileString(second.path))
            assert.strictEqual(categorized.category, 'bug', 'the /feedback picker category rides in the bundle')
            assert.strictEqual(bundle.format, 'notrecode.feedback')
            assert.strictEqual(bundle.version, 1)
            assert.strictEqual(bundle.notrecode.version, notrecodeVersion)
            assert.strictEqual(bundle.runtime.home, dirs.home)
            assert.isTrue(bundle.doctor.findings.some(finding => finding.check === 'home'))
            assert.deepStrictEqual(
              bundle.logs.map(entry => entry.file),
              ['logs/serve.log'],
            )
            assert.strictEqual(bundle.logs[0]?.bytes, log.length)
            assert.include(bundle.logs[0]?.text ?? '', 'served on 7340')
          }),
        })
      }).pipe(Effect.scoped, Effect.provide(platform)),
    30_000,
  )
})
