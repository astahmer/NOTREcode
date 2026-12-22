// K14: does the host's memory come back after many reloads? A hot TypeScript plugin file is an ES module, which Node
// never unloads; a polyglot plugin (stdio process, WASM module, Lua VM) lives in its generation's scope and is released
// when the generation drains. Each reload edits the plugin file (a new version with a 256 KiB payload) and reloads.
// An isolated TypeScript plugin (a Node child per version) is released the same way.
// Run: node --expose-gc packages/language-host/bench/reload-rss.ts <ts|isolated|lua|wasm|stdio> [reloads]
import * as NodeRuntime from '@effect/platform-node/NodeRuntime'
import * as NodeServices from '@effect/platform-node/NodeServices'
import { Host, layerNode } from '@notrecode/host'
import { contribute } from '@notrecode/kernel/contribution'
import { makeKernel } from '@notrecode/kernel/kernel'
import { definePlugin } from '@notrecode/kernel/plugin'
import { toolsExposed } from '@notrecode/runtime-contracts/exposure'
import { makePluginHost } from '@notrecode/plugin-host'
import { Effect, FileSystem, Layer, Path, Stdio } from 'effect'
import * as Digest from 'effect/crypto/Digest'
import { makeLanguageHost } from '../src/index.ts'
import { WallClock } from '@notrecode/runtime-contracts/wall-clock'

const grant = { read: [], write: [], childProcess: false, net: false, secrets: [], operations: [] }
const payload = (round: number) => `${round}:${'x'.repeat(256 * 1024)}`

const base = definePlugin({
  id: 'base',
  version: '1.0.0',
  operations: [toolsExposed],
  setup: Effect.succeed([contribute(toolsExposed).impl({ name: 'base', run: () => Effect.succeed([]) })]),
})

const rssMb = Effect.gen(function* () {
  for (let index = 0; index < 3; index++) globalThis.gc?.()
  const usage = yield* (yield* Host).memory

  return { rss: usage.rss / 1024 / 1024, retained: (usage.heapUsed + usage.external) / 1024 / 1024 }
})

const program = Effect.gen(function* () {
  const args = yield* (yield* Stdio.Stdio).args
  const scenario = args[0] ?? 'ts'
  const reloads = Number(args[1] ?? 40)
  const fs = yield* FileSystem.FileSystem
  const path = yield* Path.Path
  // Inside the package (gitignored `.runtime/`) so an isolated child resolves `@notrecode/kernel` and `effect` like an installed plugin.
  const work = path.join(yield* path.fromFileUrl(new URL('../.runtime', import.meta.url)), `rss-${WallClock.currentTimeMillis()}`)
  yield* fs.makeDirectory(work, { recursive: true })
  yield* Effect.addFinalizer(() => Effect.ignore(fs.remove(work, { recursive: true })))
  const plugins = path.join(work, 'plugins')
  yield* fs.makeDirectory(plugins)
  const examples = yield* path.fromFileUrl(new URL('../examples', import.meta.url))
  const relative = (directory: string) => path.relative(plugins, directory)
  const kernelUrl = import.meta.resolve('@notrecode/kernel/plugin')
  const effectUrl = import.meta.resolve('effect')
  const tagsScript = yield* fs.readFileString(path.join(examples, 'lua', 'tags.lua'))
  const luaScript = (round: number) => tagsScript.replace('return {', `local payload = '${payload(round)}'\nreturn {`)
  const write = (round: number) => {
    const file = path.join(plugins, 'bench.plugin.ts')
    switch (scenario) {
      case 'ts':
        return fs.writeFileString(
          file,
          `import { definePlugin } from '${kernelUrl}'\nimport { Effect } from '${effectUrl}'\nexport const payload = '${payload(round)}'\nexport default definePlugin({ id: 'bench', version: '1.0.${round}', setup: Effect.succeed([]) })\n`,
        )
      case 'isolated':
        return Effect.andThen(
          fs.writeFileString(
            path.join(work, 'plugin.ts'),
            `import { definePlugin } from '@notrecode/kernel/plugin'\nimport { Effect } from 'effect'\nexport const payload = '${payload(round)}'\nexport default definePlugin({ id: 'bench', version: '1.0.${round}', setup: Effect.succeed([]) })\n`,
          ),
          fs.writeFileString(
            file,
            `export const isolated = ${JSON.stringify({ id: 'bench', version: `1.0.${round}`, root: relative(work), entry: 'plugin.ts', grant })}\n`,
          ),
        )
      case 'lua':
        return Effect.andThen(
          fs.writeFileString(path.join(work, 'tags.lua'), luaScript(round)),
          fs.writeFileString(
            file,
            `export const polyglot = ${JSON.stringify({ id: 'lua-tags', version: `1.0.${round}`, kind: 'lua', root: relative(work), entry: ['tags.lua'], grant })}\n`,
          ),
        )
      case 'wasm':
        return fs.writeFileString(
          file,
          `export const polyglot = ${JSON.stringify({ id: 'wasm-text', version: `1.0.${round}`, kind: 'wasm', root: relative(path.join(examples, 'wasm')), entry: ['text.wasm'], grant })}\n`,
        )
      default:
        return fs.writeFileString(
          file,
          `export const polyglot = ${JSON.stringify({ id: 'text-tools', version: `1.0.${round}`, kind: 'stdio', root: relative(path.join(examples, 'python')), entry: ['python3', 'text_tools.py'], grant })}\n`,
        )
    }
  }
  const languages = yield* makeLanguageHost()
  const kernel = yield* makeKernel([base])
  const host = yield* makePluginHost({
    kernel,
    base: [base],
    sources: [{ name: 'bench', directory: plugins }],
    historyDirectory: path.join(work, 'history'),
    loaders: [languages.loader],
  }).pipe(Effect.provide(Digest.layerWebCrypto))
  yield* write(0)
  yield* host.reload
  yield* Effect.sleep('300 millis')
  const before = yield* rssMb
  for (let round = 1; round <= reloads; round++) {
    yield* write(round)
    const outcome = yield* host.reload
    if (outcome._tag !== 'Reloaded') return yield* Effect.die(new Error(`round ${round}: ${JSON.stringify(outcome)}`))
  }
  // Retired generations close in the background: give the last ones time to stop before measuring.
  yield* Effect.sleep('1 second')
  const after = yield* rssMb
  const grew = after.retained - before.retained
  yield* Effect.log(
    `${scenario}: ${reloads} reloads, heap+external ${before.retained.toFixed(1)} -> ${after.retained.toFixed(1)} MB (${((grew / reloads) * 1024).toFixed(0)} KiB per reload), RSS ${before.rss.toFixed(0)} -> ${after.rss.toFixed(0)} MB`,
  )
})

NodeRuntime.runMain(program.pipe(Effect.scoped, Effect.provide(Layer.mergeAll(NodeServices.layer, layerNode))))
