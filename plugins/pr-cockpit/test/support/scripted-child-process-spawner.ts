import { Effect, PlatformError, Redacted, Sink, Stream } from 'effect'
import { ChildProcessSpawner } from 'effect/process'

export interface SpawnedCommand {
  readonly command: string
  readonly args: ReadonlyArray<string>
  readonly cwd: string | undefined
}

export type ScriptedProcess =
  | { readonly _tag: 'Exited'; readonly exitCode: number; readonly stdout?: string; readonly stderr?: string }
  | { readonly _tag: 'NotInstalled' }
  | { readonly _tag: 'NeverExits' }

export interface ScriptedChildProcessSpawner {
  readonly spawner: ChildProcessSpawner.ChildProcessSpawner['Service']
  readonly spawned: () => ReadonlyArray<SpawnedCommand>
}

const encodeText = (text: string | undefined) => Stream.make(new TextEncoder().encode(text ?? ''))

export const makeScriptedChildProcessSpawner = (script: (command: SpawnedCommand) => ScriptedProcess): ScriptedChildProcessSpawner => {
  const spawned: Array<SpawnedCommand> = []
  const spawner = ChildProcessSpawner.make(command =>
    Effect.suspend(() => {
      if (command._tag !== 'StandardCommand') {
        return Effect.die(new Error(`Scripted spawner runs single commands only, got ${command._tag}`))
      }
      const seen: SpawnedCommand = {
        command: command.command,
        args: command.args.map(arg => (Redacted.isRedacted(arg) ? Redacted.value(arg) : arg)),
        cwd: command.options.cwd,
      }
      spawned.push(seen)
      const result = script(seen)
      if (result._tag === 'NotInstalled') {
        return Effect.fail(
          PlatformError.systemError({
            _tag: 'NotFound',
            module: 'ChildProcess',
            method: 'spawn',
            description: `spawn ${seen.command} ENOENT`,
            syscall: 'spawn',
          }),
        )
      }
      const exited = result._tag === 'Exited' ? result : undefined
      return Effect.succeed(
        ChildProcessSpawner.makeHandle({
          pid: ChildProcessSpawner.ProcessId(1),
          exitCode: exited === undefined ? Effect.never : Effect.succeed(ChildProcessSpawner.ExitCode(exited.exitCode)),
          exitStatus: exited === undefined ? Effect.never : Effect.succeed({ _tag: 'Exited', code: ChildProcessSpawner.ExitCode(exited.exitCode) }),
          isRunning: Effect.succeed(exited === undefined),
          kill: () => Effect.void,
          stdin: Sink.drain,
          stdout: encodeText(exited?.stdout),
          stderr: encodeText(exited?.stderr),
          all: Stream.concat(encodeText(exited?.stdout), encodeText(exited?.stderr)),
          getInputFd: () => Sink.drain,
          getOutputFd: () => Stream.empty,
          unref: Effect.succeed(Effect.void),
        }),
      )
    }),
  )
  return { spawner, spawned: () => [...spawned] }
}
