// oxlint-disable-next-line no-restricted-imports -- a module load hook is Node's own loader API: no Effect service observes which modules a process loads
import { registerHooks } from 'node:module'

/**
 * Run by `minimal-boot-closure.test.ts` under plain `node`, once per home: boots the local runtime on that home (no plugin
 * file, as a fresh installation has none), asks it which built-ins it loaded, and prints on one `boot-closure\t` line
 * those ids and every source file of this checkout Node evaluated, with the file that first imported each. The hook is
 * registered before anything else is imported, so the list is the whole boot, not what a test happened to touch.
 *
 * `node boot-closure-probe.ts <home>`
 */

const loaded: Array<string> = []
const importer = new Map<string, string>()
registerHooks({
  resolve: (specifier, context, nextResolve) => {
    const resolved = nextResolve(specifier, context)
    if (!importer.has(resolved.url)) importer.set(resolved.url, context.parentURL ?? '')
    return resolved
  },
  load: (url, context, nextLoad) => {
    loaded.push(url)
    return nextLoad(url, context)
  },
})

const home = process.argv[2] ?? ''
const { ConfigProvider, Effect, Layer } = await import('effect')
const NodeServices = await import('@effect/platform-node/NodeServices')
const { local, runtimeInfo } = await import('@notrecode/runtime')
const { Kernel } = await import('@notrecode/kernel/kernel-service')

const environment = Layer.mergeAll(NodeServices.layer, ConfigProvider.layer(ConfigProvider.fromEnv({ env: { NOTRECODE_HOME: home } })))
const builtins = await Effect.runPromise(
  Effect.gen(function* () {
    const kernel = yield* Kernel

    return (yield* kernel.invoke(runtimeInfo, {})).plugins.builtin
  }).pipe(Effect.provide(local({ project: home, pluginLoad: 'off' }).pipe(Layer.provide(environment))), Effect.scoped),
)
// Sources only: the checkout's own files, never a dependency under the store.
const sources = loaded.filter(url => url.startsWith('file:') && !url.includes('/node_modules/'))
console.log(`boot-closure\t${JSON.stringify({ builtins, loaded: sources.map(url => ({ url, from: importer.get(url) ?? '' })) })}`)
