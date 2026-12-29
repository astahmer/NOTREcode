import * as NodeServices from '@effect/platform-node/NodeServices'
import { ChildProcessSpawner } from 'effect/process'
import { Context, Effect, FileSystem, Layer, Path, Redacted } from 'effect'

/**
 * The Node platform services Effect provides, captured once for tests that await their own synchronous filesystem and
 * child-process helpers. The plugin's own code reads the services through its layers; this only saves each test from
 * rebuilding `NodeServices.layer` around plain synchronous fixture helpers.
 */
const services = Effect.runSync(Effect.scoped(Layer.build(NodeServices.layer)))

export const nodeFileSystem = Context.get(services, FileSystem.FileSystem)
const baseSpawner = Context.get(services, ChildProcessSpawner.ChildProcessSpawner)

export const nodeServicesLayer = Layer.mergeAll(
  Layer.succeed(FileSystem.FileSystem, nodeFileSystem),
  Path.layer,
  Layer.succeed(ChildProcessSpawner.ChildProcessSpawner, baseSpawner),
)

export interface NodeSpawnerOptions {
  readonly record?: (command: {
    readonly program: string
    readonly args: ReadonlyArray<string>
    readonly env: Readonly<Record<string, string>>
    readonly cwd: string | undefined
  }) => void
}

const unwrap = (value: string | Redacted.Redacted<string>): string => (typeof value === 'string' ? value : Redacted.value(value))

export const makeNodeSpawner = (options: NodeSpawnerOptions = {}): ChildProcessSpawner.ChildProcessSpawner['Service'] =>
  ChildProcessSpawner.make(command =>
    Effect.gen(function* () {
      if (command._tag === 'StandardCommand') {
        const commandOptions = command.options
        const envText: Record<string, string> = {}
        if (commandOptions.env === undefined || commandOptions.extendEnv === true) {
          for (const [key, value] of Object.entries(globalThis.process.env)) {
            if (value !== undefined) envText[key] = value
          }
        }
        if (commandOptions.env !== undefined) {
          for (const [key, value] of Object.entries(commandOptions.env)) {
            if (value !== undefined) envText[key] = typeof value === 'string' ? value : Redacted.value(value)
          }
        }
        options.record?.({
          program: command.command,
          args: command.args.map(unwrap),
          env: envText,
          cwd: commandOptions.cwd,
        })
      }

      return yield* baseSpawner.spawn(command)
    }),
  )
