import { assert, describe, it } from '@effect/vitest'
import { Kernel } from '@notrecode/kernel/kernel-service'
import { Effect, Layer, Path, Schema } from 'effect'
import { local } from '@notrecode/runtime'
import { ToolchainRequirements } from '@notrecode/toolchain/contracts'
import { Toolchain } from '@notrecode/toolchain/toolchain'
import { environment, platform, scratch } from './harness.ts'

/**
 * `toolchain.requirements` as a client reads it: one runtime booted on a scratch home and project, the encoded answer
 * decoded into the contract. The project's `package.json` is what each case varies; `null` writes none.
 */
const requirementsIn = (manifest: { readonly engines?: { readonly node: string }; readonly packageManager?: string } | null) =>
  Effect.gen(function* () {
    const dirs = yield* scratch
    const path = yield* Path.Path
    const file = path.join(dirs.project, 'package.json')
    if (manifest !== null) yield* dirs.writeText(file, JSON.stringify(manifest))
    const answer = yield* Effect.gen(function* () {
      const kernel = yield* Kernel

      return Schema.decodeUnknownSync(ToolchainRequirements)(yield* kernel.invokeEncoded('toolchain.requirements', {}))
    }).pipe(Effect.provide(local({ project: dirs.project, pluginLoad: 'off' }).pipe(Layer.provide(environment({ NOTRECODE_HOME: dirs.home })))))

    return { answer, file }
  })

const floorOf = (tool: string) => {
  const floor = Toolchain.requirements.find(requirement => requirement.tool === tool)?.minimum
  assert.isString(floor, `the manifest declares ${tool}`)
  return floor ?? ''
}

const rowOf = (answer: ToolchainRequirements, tool: string) => answer.requirements.find(row => row.tool === tool)

// Each case boots the local runtime (SQLite, every built-in): ~0.4 s idle, over 2 s on a loaded machine.
const bootTimeout = 30_000

describe('toolchain.requirements', () => {
  it.live(
    "answers the build's own floors when the project pins nothing",
    () =>
      Effect.gen(function* () {
        const { answer } = yield* requirementsIn(null)
        assert.isNull(answer.projectFile)
        assert.deepStrictEqual(
          answer.requirements.map(row => [row.tool, row.minimum, row.raisedBy]),
          Toolchain.requirements.map(row => [row.tool, row.minimum, null]),
        )
        for (const row of answer.requirements) {
          assert.isAbove(row.why.length, 0, `${row.tool} says why its floor exists`)
          assert.isAbove(row.upgrade.length, 0, `${row.tool} says how to raise it`)
        }
        assert.deepStrictEqual(answer.unreadable, [])
      }).pipe(Effect.scoped, Effect.provide(platform)),
    bootTimeout,
  )

  it.live(
    "raises a row to the floor the project's package.json asks for, names the field, and leaves the others alone",
    () =>
      Effect.gen(function* () {
        const { answer, file } = yield* requirementsIn({ engines: { node: '>=99.1.0' }, packageManager: 'pnpm@99.2.0' })
        assert.strictEqual(answer.projectFile, file)
        assert.deepInclude(rowOf(answer, 'node'), { minimum: '99.1.0', raisedBy: 'engines.node' })
        assert.deepInclude(rowOf(answer, 'pnpm'), { minimum: '99.2.0', raisedBy: 'packageManager' })
        assert.deepInclude(rowOf(answer, 'git'), { minimum: floorOf('git'), raisedBy: null })
        assert.deepInclude(rowOf(answer, 'jj'), { minimum: floorOf('jj'), raisedBy: null })
      }).pipe(Effect.scoped, Effect.provide(platform)),
    bootTimeout,
  )

  it.live(
    'never lowers a floor, and reports a range it cannot order with the shape to write instead',
    () =>
      Effect.gen(function* () {
        const { answer, file } = yield* requirementsIn({ engines: { node: '^24' }, packageManager: 'pnpm@1.0.0' })
        assert.strictEqual(answer.projectFile, file)
        assert.deepInclude(rowOf(answer, 'node'), { minimum: floorOf('node'), raisedBy: null })
        assert.deepInclude(rowOf(answer, 'pnpm'), { minimum: floorOf('pnpm'), raisedBy: null })
        assert.deepStrictEqual(
          answer.unreadable.map(range => [range.field, range.value]),
          [['engines.node', '^24']],
        )
        assert.include(answer.unreadable[0]?.hint ?? '', '>=x.y.z')
      }).pipe(Effect.scoped, Effect.provide(platform)),
    bootTimeout,
  )
})
