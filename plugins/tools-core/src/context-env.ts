import { Host, type HostShape } from '@notrecode/host'
import { contribute } from '@notrecode/kernel/contribution'
import { CurrentInvocation } from '@notrecode/kernel/invocation'
import { Kernel, KernelHandle } from '@notrecode/kernel/kernel-service'
import { Context, Effect, Option, Record, Schema } from 'effect'
import { shellRun, workspaceRoot } from './contracts.ts'

/** The variables a turn's shell commands see, so a nested `notre` call targets the same thread, run and project by default. */
export const contextVariables = ['NOTRE_THREAD_ID', 'NOTRE_RUN_ID', 'NOTRE_PROJECT', 'NOTRE_WORKSPACE', 'NOTRE_HOME', 'NOTRE_CLI'] as const

const quote = (value: string) => `'${value.replaceAll("'", `'\\''`)}'`

const reserved = new Set<string>(contextVariables)

/** The environment without the context variables this plugin sets per command: a daemon's inherited values never leak. */
export const withoutContextVariables = (environment: Record.ReadonlyRecord<string, string | undefined>): Record.ReadonlyRecord<string, string> =>
  Record.filter(environment, (value, name): value is string => value !== undefined && !reserved.has(name))

/** How a nested call reaches this CLI: the compiled binary itself, or `node <entry>` when running from a script (sources or the bundle). */
const cliCommand = (host: HostShape): string => {
  const entry = host.script
  if (entry === undefined || !/\.(?:[cm]?[jt]s)$/u.test(entry)) return host.execPath
  return `${host.execPath} ${entry}`
}

/** `runtime.info`'s home, as far as this module asks: which installation a nested `notre` call belongs to. */
const RuntimeHome = Schema.Struct({ home: Schema.String })

/**
 * The scope `runs.drive` publishes around the body it drives. Its key is the runs plugin's: this plugin reads the run id
 * out of it by key, like an operation id, so a kernel that drives no run simply has none — a one-shot command, the dev
 * app and this plugin's own tests never import `@notrecode/runs`.
 */
const RunScope = Context.Service<{ readonly runId: string }>('notrecode/runs/RunScope')

/** This installation's home, from `runtime.info`: read once per generation, and absent in a kernel without the runtime. */
const installationHome: Effect.Effect<Option.Option<string>> = Effect.flatMap(KernelHandle, handle =>
  handle.current.pipe(
    Effect.flatMap(kernel =>
      kernel.invokeEncoded('runtime.info', {}).pipe(
        Effect.flatMap(output => Schema.decodeUnknownEffect(RuntimeHome)(output)),
        Effect.map(found => found.home),
      ),
    ),
    Effect.option,
  ),
)

/**
 * Exports the turn's context into every `shell.run` (BB's `BB_THREAD_ID` pattern, plan 13 §4.13). It wraps the call
 * (`around`) rather than rewriting it in `prepare`: the kernel re-admits a prepared input, so a rewritten command would no
 * longer match the approval a person gave for the command the agent wrote. The prefix only adds `export NAME='value';` for
 * the values this call has (a call outside a turn has no thread or run), all quoted.
 *
 * Every value comes from an operation, a service tag or the host, never from the CLI or another plugin: the run id out of
 * the runs scope, the workspace root out of `workspace.root`, the home out of `runtime.info`. A kernel that carries none
 * of them (a one-shot `notre` command outside a turn, a plugin test) exports what it has and nothing else.
 */
export const contextEnv = Effect.fn('context env')(function* (options: { readonly project?: string | undefined }) {
  const cli = cliCommand(yield* Host)
  const home = yield* Effect.cached(installationHome)

  return contribute(shellRun).around({
    name: 'context-env',
    band: 'innermost',
    wrap: next => input =>
      Effect.gen(function* () {
        const kernel = yield* Kernel
        const invocation = yield* CurrentInvocation
        const run = yield* Effect.serviceOption(RunScope)
        const root = yield* kernel.invoke(workspaceRoot, {}).pipe(Effect.option)
        const project = invocation.scope.project ?? (invocation.scope.thread === undefined ? options.project : undefined)
        const values: ReadonlyArray<readonly [string, string | undefined]> = [
          ['NOTRE_THREAD_ID', invocation.scope.thread],
          ['NOTRE_RUN_ID', Option.getOrUndefined(Option.map(run, scope => scope.runId))],
          ['NOTRE_PROJECT', project],
          ['NOTRE_WORKSPACE', Option.getOrUndefined(Option.map(root, found => found.root))],
          ['NOTRE_HOME', Option.getOrUndefined(yield* home)],
          ['NOTRE_CLI', cli],
        ]
        const exports = values.flatMap(([name, value]) => (value === undefined ? [] : [`export ${name}=${quote(value)};`]))
        const prefix = [`unset ${contextVariables.join(' ')};`, ...exports].join(' ')
        return yield* next({
          command: `${prefix} ${input.command}`,
          ...(input.cwd === undefined ? {} : { cwd: input.cwd }),
          ...(input.timeoutMs === undefined ? {} : { timeoutMs: input.timeoutMs }),
          ...(input.background === undefined ? {} : { background: input.background }),
        })
      }),
  })
})
