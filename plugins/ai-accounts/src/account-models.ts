import { agentExternalModels } from '@notrecode/agent-runtime-contracts/cli'
import { Verdict } from '@notrecode/kernel/contribution'
import { CallerGrant, CurrentInvocation, Participants } from '@notrecode/kernel/invocation'
import { Kernel } from '@notrecode/kernel/kernel-service'
import type { Exposure } from '@notrecode/runtime-contracts/exposure'
import { type Duration, Effect, Option } from 'effect'
import type { ChildProcessSpawner } from 'effect/process'
import type { CliRunner } from './cli-runner.ts'
import { CliRunners } from './cli-runner.ts'
import { opencodeModelIdentifier } from './cli-catalog.ts'
import { type Account, AccountCliFailure, type AccountModel, accountsModels, AccountNotFound, InvalidAccount, localHost } from './contracts.ts'
import { type ProfileEnvironment, ShellCommands } from './drivers.ts'
import type { Store } from './store.ts'

/** Rows one read returns: a picker never needs more, and a runaway CLI must not grow the reply. */
const maxModels = 200

/**
 * The listing command: `--standalone` runs a private server inside this profile's XDG directories. OpenCode 2 otherwise
 * asks one background service shared by every profile, which would answer for its own home instead of this account's.
 */
const modelsArgs = ['models', '--standalone'] as const

export interface AccountModelsDeps {
  readonly store: Store
  readonly spawner: ChildProcessSpawner.ChildProcessSpawner['Service']
  /** What selects an account's profile: the same environment its status and quota reads run in. */
  readonly environmentOf: (account: Account) => ProfileEnvironment
  /** The `opencode` entry of the plugin's `cli` option (a wrapper script, a fixture), when it has one. */
  readonly cli: { readonly binary?: string | undefined; readonly args?: ReadonlyArray<string> | undefined } | undefined
  /** Bound on the listing: past it the read refuses with what to run by hand, never a hung command. */
  readonly timeout: Duration.Input
}

/**
 * Claude Code and Codex share the picker's curated catalogue. Only OpenCode starts a process, inside the enabled
 * account's own profile, because its Go and free identifiers depend on the login.
 */
export const makeAccountModels = (deps: AccountModelsDeps) => {
  const runnerFor = (account: Account): CliRunner => (account.host === localHost ? CliRunners.local(deps.spawner) : CliRunners.fleet(account.host))

  const require = (id: string) =>
    Effect.flatMap(deps.store.get(id), found =>
      Option.match(found, {
        onNone: () => Effect.fail(new AccountNotFound({ account: id, hint: 'List the accounts with accounts.list, or add one with accounts.add.' })),
        onSome: stored => Effect.succeed(stored),
      }),
    )

  const models = Effect.fn('accounts models')(function* (id: string) {
    const account = (yield* require(id)).account
    if (!account.enabled)
      return yield* new InvalidAccount({
        message: `the ${account.kind} account ${account.id} is disabled`,
        hint: `Enable it with \`notre accounts enable ${account.id}\`, then read the catalogue again.`,
      })
    if (account.kind === 'claude' || account.kind === 'codex') {
      const agent = account.kind === 'claude' ? 'claude-code' : 'codex'
      const kernel = yield* Kernel
      const catalog = yield* kernel.invoke(agentExternalModels, { agent })
      return catalog.choices.filter(choice => choice.accounts.includes(account.id)).map((choice): AccountModel => ({ id: choice.id, agent }))
    }
    if (account.kind !== 'opencode')
      return yield* new InvalidAccount({
        message: `a ${account.kind} account lists no model catalogue here`,
        hint: `Choose a claude, codex or opencode account from \`notre accounts list\`.`,
      })
    const binary = deps.cli?.binary ?? 'opencode'
    const prefix = deps.cli?.args ?? []
    const environment = deps.environmentOf(account)
    const args = [...prefix, ...modelsArgs]
    const output = yield* runnerFor(account)
      .run({
        binary,
        args,
        environment,
        cwd: account.host === localHost && account.profileDir !== null ? account.profileDir : undefined,
        timeout: deps.timeout,
      })
      .pipe(
        Effect.mapError(
          error =>
            new AccountCliFailure({
              account: account.id,
              kind: account.kind,
              message: error.message,
              hint: `${error.hint} Then list the models by hand: ${ShellCommands.line({ environment, command: [binary, ...args] })}`,
              timedOut: error.timedOut === true,
            }),
        ),
      )
    const found = [...new Set(output.stdout.map(line => line.trim()).filter(line => opencodeModelIdentifier.test(line)))].sort()
    // No identifier at all is a refusal: the CLI answered, but not with a catalogue this account is entitled to.
    if (found.length === 0)
      return yield* new AccountCliFailure({
        account: account.id,
        kind: account.kind,
        message: `${binary} listed no model identifier for ${account.id} (exit ${output.exitCode ?? 'signal'})`,
        hint: `Sign the account in with \`notre accounts sign-in ${account.id}\` (check it with \`notre accounts status ${account.id}\`), then list the models by hand in that profile: ${ShellCommands.line({ environment, command: [binary, ...args] })}`,
      })
    yield* Effect.annotateCurrentSpan({ 'account.id': account.id, 'models.count': found.length })

    const rows: ReadonlyArray<AccountModel> = found.slice(0, maxModels).map(id => ({ id, agent: 'opencode' }))
    return rows
  })

  return { models }
}

const refusal = `accounts.models reads an account's catalogue and may start its official CLI in that profile: ask the person at this machine to run \`notre accounts models --account <id>\`, or grant this caller accounts.models.`

/**
 * Reading a catalogue selects an account and starts its CLI: the same reach as `accounts.status`. The person at this
 * machine may ask; a caller that reached this kernel through a server needs `accounts.models` in its grant. An agent
 * turn and an invited guest hold neither, and the refusal names the command a person runs instead.
 */
export const modelsCaller: Effect.Effect<Verdict, never, Kernel> = Effect.gen(function* () {
  const grant = yield* CallerGrant
  if (grant !== undefined) return grant.has(accountsModels.id) ? Verdict.allow : Verdict.deny(refusal)
  const caller = yield* CurrentInvocation

  return Participants.actsAsPerson(caller.participant) ? Verdict.allow : Verdict.deny(refusal)
})

/** The tool an agent, the MCP server and the palette see; `accounts.models` stays out of @default and @guest. */
export const accountModelsExposures: ReadonlyArray<Exposure> = [
  {
    _tag: 'Tool',
    operation: accountsModels.id,
    title: 'An account’s models',
    // One identifier per line, as the official CLI spells it, so a person copies it into `--model` as is.
    render: { _tag: 'Text', lines: [{ each: '', lines: ['{id}\t{agent}'] }] },
  },
]
