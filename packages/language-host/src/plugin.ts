import type { AnyOperation } from '@notrecode/kernel/operation'
import type { Plugin } from '@notrecode/kernel/plugin'
import type { CallAs, ModuleLoader } from '@notrecode/plugin-host'
import { Host } from '@notrecode/host'
import { Duration, Effect, Exit, FileSystem, Option, Path, Schema, Scope } from 'effect'
import { ChildProcessSpawner } from 'effect/process'
import { type LanguagePluginFault, type Transport, Bind } from './bind.ts'
import { type Hello, type LanguageGrant, PolyglotSpec } from './protocol.ts'
import { confinementFor } from './sandbox.ts'
import { startLua } from './lua.ts'
import { startStdio } from './stdio.ts'
import { startWasm } from './wasm.ts'

export interface LanguageHostOptions {
  /** Per call into the plugin. Default 30 seconds. */
  readonly callTimeout?: Duration.Input
  /** How long a stdio plugin may take to write its hello. Default 15 seconds. */
  readonly readyTimeout?: Duration.Input
  /** Where a bare interpreter name (`python3`) is looked up, in order: absolute directories only, never `PATH`. */
  readonly interpreterDirectories?: ReadonlyArray<string>
  /** Run stdio plugins not granted `net` even where the OS cannot take the network away. Default false: they are refused. */
  readonly allowUnenforced?: boolean
  readonly wasm?: { readonly thread?: 'main' | 'worker'; readonly maxPages?: number }
  readonly lua?: { readonly maxMemoryBytes?: number }
}

/** Absolute paths only: a `PATH` lookup could pick a look-alike, and Nix PATH execs stall on some machines. */
const defaultInterpreterDirectories = ['/usr/bin', '/bin', '/usr/local/bin', '/opt/homebrew/bin', '/run/current-system/sw/bin']

/** What a stdio plugin's environment holds: nothing of the host's, so no secret leaks through it. */
const childEnv = { PATH: '/usr/bin:/bin', LANG: 'C.UTF-8', PYTHONDONTWRITEBYTECODE: '1', PYTHONUNBUFFERED: '1' }

/** A plugin written in another language, resolved: its content directory is absolute and its grant uses real paths. */
export interface LanguagePluginSpec {
  readonly id: string
  readonly version: string
  readonly kind: PolyglotSpec['kind']
  readonly root: string
  readonly entry: ReadonlyArray<string>
  readonly grant: LanguageGrant
}

/**
 * Builds plugins written in other languages. Captures the services they need once (the process spawner, the file
 * system, the platform), so every generation reuses them, like the plugin host does for isolated plugins.
 */
export const makeLanguageHost = Effect.fn('language host make')(function* (options: LanguageHostOptions = {}) {
  const fs = yield* FileSystem.FileSystem
  const path = yield* Path.Path
  const host = yield* Host
  const spawner = yield* Effect.serviceOption(ChildProcessSpawner.ChildProcessSpawner)
  const callTimeout = options.callTimeout ?? '30 seconds'
  const readyTimeout = options.readyTimeout ?? '15 seconds'
  const interpreterDirectories = options.interpreterDirectories ?? defaultInterpreterDirectories

  const resolveProgram = (spec: LanguagePluginSpec, program: string) =>
    Effect.gen(function* () {
      if (program.includes('/')) return path.resolve(spec.root, program)
      for (const directory of interpreterDirectories) {
        const candidate = path.join(directory, program)
        if (yield* fs.exists(candidate).pipe(Effect.orElseSucceed(() => false))) return candidate
      }
      return yield* Bind.fault(
        spec.id,
        `${program} was not found in ${interpreterDirectories.join(', ')}`,
        `Install ${program}, or name it by absolute path in the plugin's entry.`,
      )
    })

  const startOf = (spec: LanguagePluginSpec): Effect.Effect<{ readonly hello: Hello; readonly transport: Transport }, LanguagePluginFault, Scope.Scope> =>
    Effect.gen(function* () {
      const [first, ...rest] = spec.entry
      if (first === undefined) return yield* Bind.fault(spec.id, 'its entry is empty', 'Name the program (stdio), the .wasm file or the .lua script in entry.')
      const readFailed = (error: { readonly message: string }) => Bind.fault(spec.id, `${first} could not be read: ${error.message}`, 'Reinstall the plugin.')
      switch (spec.kind) {
        case 'stdio': {
          if (Option.isNone(spawner))
            return yield* Bind.fault(
              spec.id,
              'stdio plugins need a process spawner, and this host has none',
              'Provide NodeServices.layer where the plugin host runs.',
            )
          const program = yield* resolveProgram(spec, first)
          const confinement = yield* confinementFor({ platform: host.platform, grant: spec.grant }).pipe(Effect.provideService(FileSystem.FileSystem, fs))
          if (confinement.unenforced.includes('net') && options.allowUnenforced !== true)
            return yield* Bind.fault(
              spec.id,
              `it is not granted network access and this host (${host.platform}) cannot take it away`,
              `Grant it the network (notre plugins enable ${spec.id} --grant net), or set allowUnenforced to run such plugins with the network.`,
            )
          if (confinement.unenforced.length > 0)
            yield* Effect.logWarning(`plugin ${spec.id} runs without OS enforcement of: ${confinement.unenforced.join(', ')} (no sandbox for ${host.platform})`)
          yield* Effect.annotateCurrentSpan('enforced', confinement.enforced.join(','))
          const [command = program, ...prefixArgs] = confinement.prefix
          const args = confinement.prefix.length === 0 ? rest : [...prefixArgs, program, ...rest]
          return yield* startStdio({ plugin: spec.id, spawner: spawner.value, command, args, cwd: spec.root, env: childEnv, readyTimeout })
        }
        case 'wasm': {
          const bytes = yield* fs.readFile(path.resolve(spec.root, first)).pipe(Effect.mapError(readFailed))
          return yield* startWasm({ plugin: spec.id, bytes, thread: options.wasm?.thread ?? 'main', maxPages: options.wasm?.maxPages ?? 256 })
        }
        case 'lua': {
          const script = yield* fs.readFileString(path.resolve(spec.root, first)).pipe(Effect.mapError(readFailed))
          return yield* startLua({
            plugin: spec.id,
            script,
            maxMemoryBytes: options.lua?.maxMemoryBytes ?? 64 * 1024 * 1024,
            callTimeoutMs: Number(Duration.toMillis(callTimeout)),
            node: host.nodeVersion !== undefined,
          })
        }
      }
    })

  /**
   * A regular plugin whose code is another language's. Setup starts it in its own scope, closed in the background when
   * the generation closes (a process is stopped, a WASM or Lua VM released), so a reload never waits on the old one and
   * a retired generation's memory goes with it. The hello's operations become typed operations of this plugin.
   */
  const plugin = (spec: LanguagePluginSpec, known: ReadonlyArray<AnyOperation> = [], callAs?: CallAs): Plugin => {
    let operations = known
    const start = Effect.gen(function* () {
      const started = yield* startOf(spec)
      const hello = started.hello
      if (hello.plugin.id !== spec.id)
        return yield* Bind.fault(spec.id, `it says it is ${hello.plugin.id}`, `Make the hello's plugin.id say ${spec.id}, as its manifest does.`)
      const own = yield* Bind.operations(spec.id, hello.operations)

      operations = own
      return Bind.contributions({ hello, own, transport: started.transport, grant: spec.grant, callTimeout, callAs })
    })
    const setup = Effect.gen(function* () {
      const scope = yield* Scope.make()
      yield* Effect.addFinalizer(() => Effect.asVoid(Effect.forkDetach(Scope.close(scope, Exit.void))))
      return yield* Scope.provide(start, scope)
    }).pipe(Effect.withSpan('language plugin start', { attributes: { plugin: spec.id, kind: spec.kind } }))
    return {
      id: spec.id,
      version: spec.version,
      get operations() {
        return operations
      },
      setup,
    }
  }

  /**
   * The plugin host's loader for files exporting `polyglot` (a `PolyglotSpec`): how an installed plugin written in
   * another language loads, with history, revert and probation like any hot plugin.
   */
  const loader: ModuleLoader = {
    export: 'polyglot',
    load: request =>
      Effect.gen(function* () {
        const spec = yield* Schema.decodeUnknownEffect(PolyglotSpec)(request.value)
        const real = (file: string) => fs.realPath(file).pipe(Effect.orElseSucceed(() => file))
        const root = yield* real(path.resolve(path.dirname(request.file), spec.root))
        const grant = { ...spec.grant, read: yield* Effect.forEach(spec.grant.read, real), write: yield* Effect.forEach(spec.grant.write, real) }

        return plugin({ id: spec.id, version: spec.version, kind: spec.kind, root, entry: spec.entry, grant }, [], request.callAs)
      }).pipe(Effect.mapError(error => ({ reason: `the polyglot export is invalid: ${error.message}; reinstall the plugin` }))),
  }

  /**
   * The plugin with its operations known before any generation loads it: starts it once to read its hello, then stops
   * it. For tools that read `plugin.operations` up front (the conformance suite, docs); the plugin host does not need it.
   */
  const describe = (spec: LanguagePluginSpec) =>
    Effect.scoped(
      Effect.gen(function* () {
        const started = yield* startOf(spec)

        return plugin(spec, yield* Bind.operations(spec.id, started.hello.operations))
      }),
    )

  return { plugin, describe, loader }
})

export type LanguageHost = Effect.Success<ReturnType<typeof makeLanguageHost>>
