import {
  agentExternalAccount,
  agentExternalAccountFailed,
  type ExternalAccountLease,
  ExternalAccountUnavailable,
} from '@notrecode/agent-runtime-contracts/accounts'
import type { ExternalRuntimeOptions } from '@notrecode/agent-runtime-contracts/runtime-options'
import type { EventBus } from '@notrecode/events-bus'
import { contribute } from '@notrecode/kernel/contribution'
import { Kernel, type KernelShape } from '@notrecode/kernel/kernel-service'
import { definePlugin, type Plugin } from '@notrecode/kernel/plugin'
import { whenLoaded } from '@notrecode/kernel/when-loaded'
import type { ChildProcessSpawner } from 'effect/process'
import { Effect, FileSystem, Option, Path, Schema } from 'effect'
import { externalAgentPlugin } from './plugin.ts'
import { commandcodeAgentId, commandcodeKeyVariable, commandcodeLegacyKeyVariable, commandcodeProtocol, commandcodeProtocolId } from './protocol-commandcode.ts'

/**
 * The Command Code runtime: the generic external turn over `commandcodeProtocol`, plus the one account lease it needs.
 * A Command Code turn is always keyed, so this runtime never falls back to an ambient `COMMAND_CODE_API_KEY` or to the
 * CLI's own `cmd login`: without an enabled, local `api/commandcode` account it refuses, and the key it runs with is the
 * account's `secret:ALIAS` reference, resolved at spawn inside the child.
 */

/** The `accounts.list` answer this runtime reads: the fields a lease needs, and nothing it does not. */
const ListedAccount = Schema.Struct({
  account: Schema.Struct({
    id: Schema.String,
    kind: Schema.String,
    host: Schema.String,
    provider: Schema.NullOr(Schema.String),
    secret: Schema.NullOr(Schema.String),
    enabled: Schema.Boolean,
    priority: Schema.Number,
  }),
  auth: Schema.optionalKey(Schema.NullOr(Schema.Struct({ state: Schema.String, detail: Schema.String }))),
})
const Listing = Schema.Array(ListedAccount)
const decodeListing = Schema.decodeUnknownOption(Listing)

/** The account plugin's list operation: a read-only contract, invoked by id so this package needs no dependency on it. */
const accountsListId = 'accounts.list'

/** The account plugin's refusal record, by id for the same reason: routing then skips the key the provider refused. */
const accountsMarkRefusedId = 'accounts.markRefused'

/** The installation's own description, for the private CLI home a turn runs in. */
const runtimeInfoId = 'runtime.info'
const HomeView = Schema.Struct({ home: Schema.String })
const decodeHome = Schema.decodeUnknownOption(HomeView)
const decodeTagged = Schema.decodeUnknownOption(Schema.Struct({ _tag: Schema.String }))

/** The platform services the lease needs, read once in the plugin's setup. */
interface Platform {
  readonly fs: FileSystem.FileSystem
  readonly path: Path.Path
}

/** The models provider prefix a Command Code key is stored under. */
const commandcodeProvider = 'commandcode'

/** The tag of a wire-shaped error, for a message that names what failed without echoing the store's internals. */
const tagOf = (error: unknown) =>
  Option.getOrElse(
    Option.map(decodeTagged(error), decoded => decoded._tag),
    () => 'an unexpected error',
  )

/**
 * The private home one account's CLI runs in: `<installation home>/agent-runtimes/commandcode/<account>`, created 0700.
 * The CLI keeps `auth.json`, its settings, its transcripts and its session ids under the home, so this is what keeps a
 * turn off the person's `~/.commandcode` (no unmanaged login to inherit, no personal allow-list to obey) while still letting
 * a follow-up turn `--resume` the session this account already ran.
 */
const homeFor = Effect.fn('home for')(function* (deps: Platform, kernel: KernelShape, account: string) {
  const read = yield* Effect.option(kernel.invokeEncoded(runtimeInfoId, {}))
  const home = Option.flatMap(read, decoded => decodeHome(decoded))
  if (Option.isNone(home))
    return yield* new ExternalAccountUnavailable({
      agent: commandcodeAgentId,
      message: 'the installation home could not be read from `runtime.info`, so no private Command Code home can be made for this turn',
      hint: 'Run the turn from a booted installation (`notre agent.run`, the web app or `notre serve`): `runtime.info` names the home every profile keeps its state under.',
    })
  const directory = deps.path.join(home.value.home, 'agent-runtimes', commandcodeProtocolId, account)
  yield* deps.fs.makeDirectory(directory, { recursive: true, mode: 0o700 }).pipe(
    Effect.andThen(deps.fs.chmod(directory, 0o700)),
    Effect.mapError(
      () =>
        new ExternalAccountUnavailable({
          agent: commandcodeAgentId,
          message: `the private Command Code home ${directory} could not be created`,
          hint: `Check that ${home.value.home} is writable, then retry agent.run.`,
        }),
    ),
  )

  return directory
})

/**
 * The lease: the enabled, local `api/commandcode` account that has not run this turn yet, with the reference its key is
 * stored under. Nothing here is a credential — `environment` carries `secret:ALIAS`, which `runExternalProcess` resolves
 * inside the child — and a remote account is refused rather than run, because a key in a child's environment cannot leave
 * this machine.
 */
const leaseOf = Effect.fn('lease of')(function* (
  deps: Platform,
  kernel: KernelShape,
  input: { readonly agent: string; readonly exclude: ReadonlyArray<string> },
): Effect.fn.Return<ExternalAccountLease, ExternalAccountUnavailable> {
  const refuse = (message: string, hint: string) => new ExternalAccountUnavailable({ agent: input.agent, message, hint })
  if (Option.isNone(yield* Effect.option(kernel.operation(accountsListId))))
    return yield* refuse(
      'the Command Code runtime leases an api/commandcode account, and no plugin answers accounts.list',
      'Turn the ai-accounts plugin on (`notre plugins enable ai-accounts`), then add the account with `notre accounts add --kind api --provider commandcode --secret secret:COMMAND_CODE_API_KEY`.',
    )
  const listed = yield* kernel
    .invokeEncoded(accountsListId, { kind: 'api' })
    .pipe(
      Effect.catch(error =>
        Effect.fail(
          refuse(
            `accounts.list failed (${tagOf(error)}), so no Command Code account could be leased`,
            'Run `notre accounts list` to see what the account store holds, fix what it reports, then retry agent.run.',
          ),
        ),
      ),
    )
  const decoded = decodeListing(listed)
  if (Option.isNone(decoded))
    return yield* refuse(
      'accounts.list answered a shape this agent CLI cannot read',
      "Update NOTREcode and the ai-accounts plugin together: the lease reads accounts.list's own contract.",
    )
  const keyed = decoded.value.filter(view => view.account.kind === 'api' && view.account.provider === commandcodeProvider)
  const ids = keyed.map(view => view.account.id)
  if (keyed.length === 0)
    return yield* refuse(
      'no api account for commandcode is configured, so this turn has no key to run with',
      'Add one with `notre accounts add --kind api --provider commandcode --secret secret:COMMAND_CODE_API_KEY` after `notre secrets set COMMAND_CODE_API_KEY`; a Command Code turn never falls back to an ambient key or to `cmd login`.',
    )
  const enabled = keyed.filter(view => view.account.enabled)
  if (enabled.length === 0)
    return yield* refuse(
      `the api account ${ids.join(', ')} for commandcode is disabled`,
      `Enable it with \`notre accounts enable ${ids[0] ?? '<account>'}\`, or add another account.`,
    )
  const local = enabled.filter(view => view.account.host === 'local')
  if (local.length === 0)
    return yield* refuse(
      `the api account ${ids.join(', ')} lives on another host: this agent CLI requires the account's local profile home`,
      "Run the turn on this machine: a key is set in the child's environment here, so an account on a fleet worker would need its key there. Add a local account with `notre accounts add --id commandcode-local --kind api --provider commandcode --secret secret:COMMAND_CODE_API_KEY`.",
    )
  const untried = local.filter(view => !input.exclude.includes(view.account.id))
  if (untried.length === 0)
    return yield* refuse(
      `the api account ${local.map(view => view.account.id).join(', ')} already ran or was refused for this turn`,
      'Add another Command Code account, or wait for the refused one to recover and retry agent.run.',
    )
  const usable = untried.filter(view => view.auth?.state !== 'unauthenticated').sort((a, b) => a.account.priority - b.account.priority)
  const refused = untried[0]
  // Worded without "signed out": a refused key is not fixed by a sign-in, so the turn must fail rather than wait for one.
  if (usable.length === 0 && refused !== undefined)
    return yield* refuse(
      `the api account ${untried.map(view => view.account.id).join(', ')} for commandcode cannot run: ${refused.auth?.detail ?? 'no reason recorded'}`,
      `Store a new Command Code key (\`cmd login\` or Command Code Studio) under the account's secret, then run accounts.clearRefusal for ${refused.account.id}.`,
    )
  // A local account with no key cannot run: say so rather than start a CLI that would sign in with whatever it finds.
  const keyedAccount = usable.find(view => view.account.secret !== null)
  if (keyedAccount === undefined)
    return yield* refuse(
      `the api account ${usable.map(view => view.account.id).join(', ')} stores no secret: reference`,
      'Add the key with `notre secrets set COMMAND_CODE_API_KEY`, then `notre accounts add --kind api --provider commandcode --secret secret:COMMAND_CODE_API_KEY`.',
    )
  const secret = keyedAccount.account.secret
  if (secret === null) return yield* refuse('this Command Code account stores no secret: reference', 'Run `notre accounts list` to inspect it.')
  const home = yield* homeFor(deps, kernel, keyedAccount.account.id)

  return {
    account: keyedAccount.account.id,
    environment: { HOME: home, [commandcodeKeyVariable]: secret, [commandcodeLegacyKeyVariable]: null },
    host: 'local',
  }
})

/** The keyed account lease, as its own plugin: it reads the accounts the ai-accounts plugin stores, and stores nothing. */
const commandcodeAccountPlugin: Plugin<FileSystem.FileSystem | Path.Path> = definePlugin({
  id: `agent-runtimes-${commandcodeAgentId}-accounts`,
  version: '0.1.0',
  setup: Effect.gen(function* () {
    // Read in the plugin's own scope: a contribution's run gets the kernel, not the platform services.
    const fs = yield* FileSystem.FileSystem
    const path = yield* Path.Path

    return [
      whenLoaded(
        contribute(agentExternalAccount).impl({
          name: 'commandcode-api-account',
          strength: 'normal',
          match: { keys: [commandcodeAgentId] },
          run: input =>
            Effect.gen(function* () {
              const kernel = yield* Kernel
              return yield* leaseOf({ fs, path }, kernel, input)
            }),
        }),
      ),
      whenLoaded(
        contribute(agentExternalAccountFailed).impl({
          name: 'commandcode-api-account-failed',
          strength: 'normal',
          match: { keys: [commandcodeAgentId] },
          run: input =>
            Effect.gen(function* () {
              const kernel = yield* Kernel
              yield* kernel.invokeEncoded(accountsMarkRefusedId, { account: input.account, refusal: input.reason, message: input.message.slice(0, 500) })

              return { retry: true }
            }).pipe(
              Effect.catch(error =>
                Effect.as(
                  Effect.logWarning('could not record the refused Command Code account; not retrying another one', {
                    account: input.account,
                    error: tagOf(error),
                  }),
                  { retry: false },
                ),
              ),
            ),
        }),
      ),
    ]
  }),
})

/**
 * Two plugins under the runtime's id: the generic external turn, and the account lease only it uses. `builtin()` loads one
 * plugin per entry, so the pair is composed here rather than exposing an account plugin a caller could load alone.
 */
const compose = <R>(id: string, version: string, parts: ReadonlyArray<Plugin<R>>): Plugin<R> =>
  definePlugin({
    id,
    version,
    operations: parts.flatMap(part => part.operations ?? []),
    setup: Effect.map(
      Effect.forEach(parts, part => part.setup, { concurrency: 1 }),
      lists => lists.flat(),
    ),
  })

/**
 * Command Code through its official CLI in headless mode (`cmd -p <prompt> --output-format json`), on an
 * `api/commandcode` account's key, resuming its own session per notrecode thread. Off by default: a turn spends the
 * account's credits, and no CLI auth file is read.
 */
export const commandcodeRuntime = (
  options: ExternalRuntimeOptions = {},
): Plugin<FileSystem.FileSystem | Path.Path | ChildProcessSpawner.ChildProcessSpawner | EventBus> =>
  compose(`agent-runtimes-${commandcodeAgentId}`, '0.1.0', [
    externalAgentPlugin(
      {
        id: commandcodeAgentId,
        description: 'Command Code through `cmd -p --output-format json`, resuming its own session per thread and running in the thread workspace.',
        protocol: commandcodeProtocolId,
        requiresAccountPlugin: true,
        ...options,
      },
      { protocols: [commandcodeProtocol] },
    ),
    commandcodeAccountPlugin,
  ])
