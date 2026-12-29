/* oxlint-disable antislop/no-export-bag -- the xcrun command runner and environment helpers are the one seam the iOS platform and its tests import together; a namespace class would only wrap them. */
import { Effect } from 'effect'
import type { ChildProcessSpawner } from 'effect/process'
import { DeviceOperationFailed } from '../domain/device-errors.ts'
import type { DeviceCockpitOperationError } from '../domain/device-errors.ts'
import { makeSpawnCommandRunner as makeRawSpawnCommandRunner, pickCommandEnvironment } from './command-runner.ts'
import type { CommandEnvironment, CommandOptions } from './command-runner.ts'

export interface CommandResult {
  readonly stdout: string
  readonly stderr: string
  readonly exitCode: number | null
  readonly signal: string | null
}

export interface CommandRunner {
  readonly run: (command: string, args: ReadonlyArray<string>, options: CommandOptions) => Effect.Effect<CommandResult, DeviceCockpitOperationError>
}

const decoder = new TextDecoder()

const withoutDetail = (args: ReadonlyArray<string>): string => {
  const visible = args.slice(0, 4).join(' ')
  return args.length > 4 ? `${visible} …` : visible
}

export const makeSpawnCommandRunner = (env: CommandEnvironment, spawner: ChildProcessSpawner.ChildProcessSpawner['Service']): CommandRunner => {
  const raw = makeRawSpawnCommandRunner(env, spawner, {
    describeCommand: (command, args) => `${command} ${withoutDetail(args)}`,
  })
  return {
    run: (command, args, options) =>
      Effect.gen(function* () {
        const result = yield* raw.run(command, args, options)
        if (result.exitCode !== 0) {
          const detail = result.stderr.trim() || (result.signal !== null ? `stopped by ${result.signal}` : `exit code ${result.exitCode ?? 'unknown'}`)
          return yield* Effect.fail(new DeviceOperationFailed({ message: `\`${command} ${withoutDetail(args)}\` failed: ${detail}` }))
        }

        return {
          stdout: decoder.decode(result.stdout),
          stderr: result.stderr,
          exitCode: result.exitCode,
          signal: result.signal,
        }
      }),
  }
}

export interface XcrunEnvironment {
  readonly platform?: NodeJS.Platform
  readonly env?: CommandEnvironment
  readonly runner?: CommandRunner
}

export const environmentOf = (environment: XcrunEnvironment, host: { readonly platform: string; readonly env: CommandEnvironment }) => ({
  // SAFETY: host.platform is the Node host's platform string, whose values are all NodeJS.Platform members.
  platform: environment.platform ?? (host.platform as NodeJS.Platform),
  env: environment.env ?? host.env,
})

const COMMAND_ENVIRONMENT_KEYS = [
  'HOME',
  'PATH',
  'TMPDIR',
  'LANG',
  'DEVELOPER_DIR',
  'SERVE_SIM_STATE_DIR',
  'SERVE_SIM_SIMPB_DIR',
  'SERVE_SIM_CAPTURE_CA_DIR',
] as const

export const commandEnvironmentOf = (env: CommandEnvironment): CommandEnvironment => pickCommandEnvironment(env, COMMAND_ENVIRONMENT_KEYS)
