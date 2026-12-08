import { assert, describe, it } from '@effect/vitest'
import { Kernel } from '@maocode/kernel'
import { toolsExposed } from '@maocode/mcp/contracts'
import { builtinPlugins, local } from '@maocode/runtime'
import { registerPluginApiModules } from '@maocode/runtime/plugin-api-registry'
import { Effect, Layer, Option } from 'effect'
import { environment, platform, scratch } from './harness.ts'

// How a real entry point loads plugin files in its own process (`apps/cli/src/start.ts`): a plugin file's imports
// (`@maocode/kernel`, `@maocode/mcp`, `effect`) resolve to this process's copies.
registerPluginApiModules(() => import('@maocode/runtime/plugin-api-modules').then(modules => modules.pluginApiModules))

/** What `plugins install` writes as `plugins/hello/hello.plugin.ts`: the guide's plugin, its tools exposed ungated. */
const helloPluginFile = `import { contribute, defineOperation, definePlugin } from '@maocode/kernel'
import { exposeTools } from '@maocode/mcp'
import { Effect, Schema } from 'effect'

const helloGreet = defineOperation({
  id: 'hello.greet',
  kind: 'query',
  description: 'Greets someone by name. Read-only.',
  input: Schema.Struct({ name: Schema.String }),
  output: Schema.Struct({ text: Schema.String }),
})

export default definePlugin({
  id: 'hello',
  version: '1.0.0',
  operations: [helloGreet],
  setup: Effect.succeed([
    contribute(helloGreet).impl({ name: 'hello', run: input => Effect.succeed({ text: 'Hello ' + input.name }) }),
    exposeTools({ name: 'hello', entries: [{ _tag: 'Tool', operation: 'hello.greet' }] }),
  ]),
})
`

/**
 * A plugin file that contributes to an operation nobody defines: it declares `hello.greet` and contributes to
 * `ghost.greet` without declaring it. The kernel must keep rejecting that file, however permissive the base is.
 */
const brokenPluginFile = `import { contribute, defineOperation, definePlugin } from '@maocode/kernel'
import { Effect, Schema } from 'effect'

const Greet = Schema.Struct({ name: Schema.String })
const helloGreet = defineOperation({
  id: 'hello.greet',
  kind: 'query',
  description: 'Greets someone by name. Read-only.',
  input: Greet,
  output: Schema.Struct({ text: Schema.String }),
})
const ghostGreet = defineOperation({
  id: 'ghost.greet',
  kind: 'query',
  description: 'Nobody defines this one: its contribution has no operation to land on.',
  input: Greet,
  output: Schema.Struct({ text: Schema.String }),
})

export default definePlugin({
  id: 'hello',
  version: '1.0.0',
  operations: [helloGreet],
  setup: Effect.succeed([
    contribute(helloGreet).impl({ name: 'hello', run: input => Effect.succeed({ text: 'Hello ' + input.name }) }),
    contribute(ghostGreet).impl({ name: 'ghost', run: input => Effect.succeed({ text: 'Boo ' + input.name }) }),
  ]),
})
`

/** The installation state after `mao plugins install docs/guide/hello-plugin` and `mao plugins enable tracing`. */
const homeWith = (options: { readonly tracing: boolean; readonly pluginFile: string }) =>
  Effect.gen(function* () {
    const dirs = yield* scratch
    const installed = { hello: { enabled: true } }
    yield* dirs.writeJson(dirs.installationFile, {
      plugins: options.tracing ? { installed, builtin: { tracing: { enabled: true } } } : { installed },
    })
    yield* dirs.writeText(`${dirs.home}/plugins/hello/hello.plugin.ts`, options.pluginFile)
    return dirs
  })

/** A boot that loads the home's plugin files, as the CLI does whenever `plugins/` holds one. */
const profile = { project: null, pluginLoad: 'once', builtins: builtinPlugins } as const

const boot = (options: {
  readonly home: string
  readonly project: string
  /** What a bundled generated query passes: the entries its recorded plan names, and nothing else. */
  readonly onlyBuiltins?: ReadonlyArray<string>
}) =>
  Effect.gen(function* () {
    const kernel = yield* Kernel
    const greet = yield* Effect.option(kernel.invokeEncoded('hello.greet', { name: 'Ada' }))
    const exposed = yield* Effect.option(kernel.invoke(toolsExposed, {}))
    return { greet, exposed }
  }).pipe(
    Effect.provide(
      local(options.onlyBuiltins === undefined ? profile : { ...profile, onlyBuiltins: options.onlyBuiltins }).pipe(
        Layer.provideMerge(environment({ MAOCODE_HOME: options.home, MAOCODE_PROJECT: options.project, MAOCODE_SHARED_SERVER: 'off' })),
      ),
    ),
  )

/**
 * `mao runs inspect <run>` tells a reader to run `mao plugins enable tracing`, which adds the generated `traces.*` and
 * `runs.inspect` commands. From a bundle a generated query boots only the built-ins its plan names (`apps/cli/src/
 * exposed/narrow.ts`); a home with plugin files still loads them, so that narrowed base is the one the host composes.
 * The guide's plugin marks its tools with `exposeTools`, which targets mcp's `tools.exposed`: an operation the narrowed
 * base does not hold, so the whole plugin file was rejected on every such boot (CLI finding 1, 2026-12-01).
 */
describe('an installed plugin that exposes tools', () => {
  it.live(
    'still loads after tracing is enabled',
    () =>
      Effect.scoped(
        Effect.gen(function* () {
          const dirs = yield* homeWith({ tracing: true, pluginFile: helloPluginFile })
          // The boot set a bundled query records: the plan of `runs.inspect` reaches threads, runs and tracing, never
          // mcp, so `tools.exposed` is only there if the runtime composes every enabled built-in beside the files.
          const served = yield* boot({ home: dirs.home, project: dirs.project, onlyBuiltins: ['threads', 'runs', 'tracing'] })
          assert.deepStrictEqual(Option.getOrNull(served.greet), { text: 'Hello Ada' })
          assert.include(JSON.stringify(served.exposed), 'hello.greet', 'the tool the plugin exposes was dropped with it')
        }),
      ).pipe(Effect.provide(platform)),
    // Two runtimes boot: the built-ins compose, then the plugin file loads through the host.
    30_000,
  )

  it.live(
    'loads the same way when the boot is not narrowed, tracing on or off',
    () =>
      Effect.scoped(
        Effect.gen(function* () {
          for (const tracing of [true, false]) {
            const dirs = yield* homeWith({ tracing, pluginFile: helloPluginFile })
            const served = yield* boot({ home: dirs.home, project: dirs.project })
            assert.deepStrictEqual(Option.getOrNull(served.greet), { text: 'Hello Ada' }, `tracing ${tracing}`)
          }
        }),
      ).pipe(Effect.provide(platform)),
    30_000,
  )

  it.live(
    'still rejects a plugin file that targets an operation nobody defines',
    () =>
      Effect.scoped(
        Effect.gen(function* () {
          const dirs = yield* homeWith({ tracing: true, pluginFile: brokenPluginFile })
          const served = yield* boot({ home: dirs.home, project: dirs.project, onlyBuiltins: ['threads', 'runs', 'tracing'] })
          // The generation with this file is rejected, so neither its operation nor its neighbour is served.
          assert.isTrue(Option.isNone(served.greet), 'the kernel served a plugin file that contributes to an unknown operation')
        }),
      ).pipe(Effect.provide(platform)),
    30_000,
  )
})

/**
 * A plugin kept in its own repository (plans/09 "External plugins") runs processes, keeps SQL tables, opens a TLS
 * socket, resolves workspace paths and reads secrets. Each of those imports must answer with this process's copy: a
 * missing one fails the import (the shim package exports only what the host registers), a second copy breaks service
 * identity (`Secrets` from the plugin would not be the `Secrets` the runtime provides).
 */
const packagePluginFile = `import { contribute, defineOperation, definePlugin } from '@maocode/kernel'
import * as NodeSocket from '@effect/platform-node/NodeSocket'
import { PageCommands } from '@maocode/runtime-contracts/page-commands'
import { RedactedString } from '@maocode/runtime-contracts/redacted-string'
import { Secrets } from '@maocode/runtime-contracts/secrets'
import { migrate } from '@maocode/storage'
import { makeResolver } from '@maocode/tools-core/workspace'
import { Effect, Schema } from 'effect'
import { Base64 } from 'effect/encoding'
import { ChildProcessSpawner } from 'effect/process'
import { SqlClient } from 'effect/sql'

const helloGreet = defineOperation({
  id: 'hello.greet',
  kind: 'query',
  description: 'Says which host modules this plugin sees. Read-only.',
  input: Schema.Struct({ name: Schema.String }),
  output: Schema.Struct({ text: Schema.String }),
})

export default definePlugin({
  id: 'hello',
  version: '1.0.0',
  operations: [helloGreet],
  setup: Effect.succeed([
    contribute(helloGreet).impl({
      name: 'hello',
      run: () =>
        Effect.gen(function* () {
          const services = yield* Effect.all([Effect.serviceOption(Secrets), Effect.serviceOption(ChildProcessSpawner.ChildProcessSpawner), Effect.serviceOption(SqlClient.SqlClient)])
          const helpers = [NodeSocket.makeTls, PageCommands.input, RedactedString, migrate, makeResolver, Base64.encode].map(each => typeof each)
          return { text: [...services.map(each => each._tag), ...helpers].join(' ') }
        }),
    }),
  ]),
})
`

describe('a plugin laid out as a package', () => {
  it.live(
    'imports the host modules it needs and resolves the host services through them',
    () =>
      Effect.scoped(
        Effect.gen(function* () {
          const dirs = yield* homeWith({ tracing: false, pluginFile: packagePluginFile })
          const served = yield* boot({ home: dirs.home, project: dirs.project })
          assert.deepStrictEqual(Option.getOrNull(served.greet), { text: 'Some Some Some function function function function object function' })
        }),
      ).pipe(Effect.provide(platform)),
    30_000,
  )
})
