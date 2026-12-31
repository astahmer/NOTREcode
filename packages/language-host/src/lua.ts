import { Effect, type Scope, Schema } from 'effect'
import { type LanguagePluginFault, type Transport, Bind } from './bind.ts'
import { type CallbackReply, type CallExit, decodeHello, type Hello } from './protocol.ts'

export interface LuaStart {
  readonly plugin: string
  readonly script: string
  /** Bytes the VM may allocate. */
  readonly maxMemoryBytes: number
  /** CPU time one call may spend in Lua before it is stopped (a loop that never yields included). */
  readonly callTimeoutMs: number
  /** Running on Node, whose wasm loader must not mistake another test's browser globals for its own environment. */
  readonly node: boolean
}

/** Lua's standard libraries the VM opens: no `io`, `os`, `package` or `debug`; `dofile`/`loadfile`/`load` are removed. */
const libraries = ['_G', 'table', 'string', 'math', 'utf8', 'coroutine'] as const

const registry = -1001000

/** What wasmoon's Emscripten loader sniffs in Node to choose where `glue.wasm` lives and which environment it is in. */
const loaderGlobals = ['window', 'document', 'location', 'self', 'importScripts'] as const

/** Serializes the short windows in which those globals are hidden, so two starts never restore them under each other. */
let loading: Promise<void> = Promise.resolve()

/**
 * Runs one wasmoon load or engine start with any browser globals hidden on Node, then puts them back. Unit files share a
 * worker (`isolate: false`), and a DOM file's `document` or `location` otherwise sends Emscripten to a URL or makes it
 * read `location.href` as a file path, failing the plugin at once; the browser runtime keeps its globals.
 */
const withoutBrowserGlobals = <A>(node: boolean, run: () => Promise<A>): Promise<A> => {
  if (!node) return run()
  // oxlint-disable-next-line antislop/no-passthrough-variable -- snapshot: `loading` must hold this load's gate before the chain starts
  const current = loading
  let release: () => void = () => {}
  loading = new Promise<void>(resolve => {
    release = resolve
  })
  return current.then(async () => {
    const hidden = new Map<string, PropertyDescriptor>()
    for (const name of loaderGlobals) {
      const descriptor = Object.getOwnPropertyDescriptor(globalThis, name)
      if (descriptor === undefined) continue
      if (descriptor.configurable) {
        Object.defineProperty(globalThis, name, {
          value: undefined,
          configurable: true,
          enumerable: descriptor.enumerable ?? false,
          writable: true,
        })
        hidden.set(name, descriptor)
      } else if (descriptor.writable === true) {
        Reflect.set(globalThis, name, undefined)
        hidden.set(name, descriptor)
      }
    }
    try {
      return await run()
    } finally {
      for (const [name, descriptor] of hidden) {
        if (descriptor.configurable) Object.defineProperty(globalThis, name, descriptor)
        else Reflect.set(globalThis, name, 'value' in descriptor ? descriptor.value : undefined)
      }
      release()
    }
  })
}

/** Runs the plugin script, then keeps its handlers in Lua and lets the host dispatch to them by contribution name. */
const prelude = (script: string) => `
dofile, loadfile, load, require = nil, nil, nil, nil
local plugin = (function() ${script}
end)()
notrecode = {}
function notrecode.invoke(ctx, operation, input)
  local reply = ctx.__invoke(operation, input):await()
  if reply.error ~= nil then return nil, reply.error end
  return reply.ok
end
local handlers = {}
for _, contribution in ipairs(plugin.contributions or {}) do
  handlers[contribution.name] = contribution.run
  contribution.run = nil
end
__notrecode_hello = plugin
function __notrecode_dispatch(name, payload, ctx)
  local handler = handlers[name]
  if handler == nil then error('no handler named ' .. tostring(name)) end
  return handler(payload, ctx)
end
`

/** A table Lua handed over as an object: the hello, before `decodeHello` checks its shape. */
const JsonObject = Schema.Record(Schema.String, Schema.Json)
type JsonObject = typeof JsonObject.Type

const isRecord = (value: unknown): value is JsonObject => typeof value === 'object' && value !== null && !Array.isArray(value)

/** Lua has one table type: an empty `{}` reaches JavaScript as an object, so the hello's empty lists are read as lists. */
const helloOf = <A>(value: A) =>
  isRecord(value)
    ? {
        ...value,
        operations: isRecord(value.operations) && Object.keys(value.operations).length === 0 ? [] : value.operations,
        contributions: isRecord(value.contributions) && Object.keys(value.contributions).length === 0 ? [] : value.contributions,
      }
    : value

const asJson = Schema.decodeUnknownEffect(Schema.Json)

/** Every empty object becomes an empty list: what an empty Lua table meant when the contract wanted a list. */
const emptyTablesAsLists = (value: Schema.Json): Schema.Json => {
  if (Array.isArray(value)) return value.map(emptyTablesAsLists)
  if (typeof value !== 'object' || value === null) return value
  const entries = Object.entries(value)
  return entries.length === 0 ? [] : Object.fromEntries(entries.map(([key, each]) => [key, emptyTablesAsLists(each)]))
}

/**
 * A Lua script run by wasmoon (official Lua compiled to WebAssembly) for the lifetime of the current scope. The script
 * returns its hello table whose contributions each hold `run = function(payload, ctx)`; a handler returns the result, or
 * `nil, error` for the operation's typed error; `error(...)` is a fault. `notrecode.invoke(ctx, id, input)` calls the
 * kernel (checked against the grant) and returns `value` or `nil, error`. Each call runs in its own coroutine, so a
 * handler waiting on the kernel does not block the others.
 */
export const startLua = Effect.fn('lua start')(function* (
  options: LuaStart,
): Effect.fn.Return<{ readonly hello: Hello; readonly transport: Transport }, LanguagePluginFault, Scope.Scope> {
  const plugin = options.plugin
  const wasmoon = yield* Effect.tryPromise({
    try: () => withoutBrowserGlobals(options.node, () => import('wasmoon')),
    catch: error => Bind.fault(plugin, `the Lua runtime could not load: ${String(error)}`, 'Reinstall notrecode: wasmoon ships with @notrecode/language-host.'),
  })
  const engine = yield* Effect.acquireRelease(
    Effect.tryPromise({
      try: () =>
        withoutBrowserGlobals(options.node, () =>
          new wasmoon.LuaFactory().createEngine({ openStandardLibs: false, injectObjects: false, enableProxy: false, traceAllocations: true }),
        ),
      catch: error => Bind.fault(plugin, `the Lua VM did not start: ${String(error)}`, 'Check that WebAssembly is available on this runtime.'),
    }),
    vm => Effect.sync(() => vm.global.close()),
  )
  const global = engine.global
  for (const library of libraries) global.loadLibrary(library as never)
  global.setMemoryMax(options.maxMemoryBytes)
  const loaded = yield* Effect.try({
    try: () => {
      engine.doStringSync(prelude(options.script))
      return helloOf(global.get('__notrecode_hello'))
    },
    catch: error =>
      Bind.fault(
        plugin,
        `its script failed: ${error instanceof Error ? error.message.split('\n')[0] : String(error)}`,
        `Fix ${plugin}'s script: it must return its hello table.`,
      ),
  })
  const hello = yield* decodeHello(loaded).pipe(
    Effect.mapError(error =>
      Bind.fault(plugin, `its hello is invalid: ${error.message}`, 'Return a table with protocol = 1, plugin, operations and contributions.'),
    ),
  )
  const lua = global.lua

  const transport: Transport = {
    repair: emptyTablesAsLists,
    call: request =>
      Effect.gen(function* () {
        const ctx = {
          invocation: request.invocation,
          __invoke: (operation: string, input: Schema.Json): Promise<CallbackReply> =>
            request.runtime.promise(
              Effect.flatMap(asJson(input ?? null), json => request.callbacks({ operation, input: json })).pipe(
                Effect.orElseSucceed((): CallbackReply => ({ error: { _tag: 'Defect', message: 'the input is not JSON' } })),
              ),
            ),
        }
        const outcome = yield* Effect.tryPromise({
          try: async () => {
            const thread = global.newThread()
            const ref = lua.luaL_ref(global.address, registry)
            try {
              lua.lua_getglobal(thread.address, '__notrecode_dispatch')
              thread.pushValue(request.contribution.name)
              thread.pushValue(request.payload)
              thread.pushValue(ctx)
              return await thread.run(3, { timeout: options.callTimeoutMs })
            } finally {
              lua.luaL_unref(global.address, registry, ref)
            }
          },
          catch: error => (error instanceof Error ? (error.message.split('\n')[0] ?? error.message) : String(error)),
        }).pipe(Effect.result)
        if (outcome._tag === 'Failure') return { _tag: 'Fault', message: outcome.failure } satisfies CallExit
        const [value, error] = outcome.success
        if (error !== undefined && error !== null)
          return yield* asJson(error).pipe(
            Effect.map((json): CallExit => ({ _tag: 'Failure', error: json })),
            Effect.orElseSucceed((): CallExit => ({ _tag: 'Fault', message: 'its error is not JSON' })),
          )
        return yield* asJson(value ?? null).pipe(
          Effect.map((json): CallExit => ({ _tag: 'Success', value: json })),
          Effect.orElseSucceed((): CallExit => ({ _tag: 'Fault', message: `${request.contribution.name} returned something that is not JSON` })),
        )
      }),
  }
  return { hello, transport }
})
