import { contribute } from '@notrecode/kernel/contribution'
import { Participants } from '@notrecode/kernel/invocation'
import { Kernel } from '@notrecode/kernel/kernel-service'
import { whenLoaded } from '@notrecode/kernel/when-loaded'
import { Effect } from 'effect'
import { type AccountKind, accountsAdd, accountsAdopt, accountsStatus } from './contracts.ts'

/** The plugin that runs a subscription's turns through its official CLI: `agent-runtimes` registers each CLI's agent. */
const runtimesPlugin = 'agent-runtimes'

type Agents = Readonly<Record<string, Exclude<AccountKind, 'api'>>>

const isLoaded = (agent: string) => Effect.flatMap(Effect.service(Kernel), kernel => Effect.isSuccess(kernel.invokeEncoded('agents.get', { id: agent })))

/** Turns agent-runtimes on when an agent serving one of `kinds` is not loaded; true when it did. Best effort. */
const turnRuntimesOnFor = Effect.fn('accounts turn runtimes on')(function* (agents: Agents, kinds: ReadonlySet<AccountKind>) {
  const wanted = Object.entries(agents).flatMap(([agent, kind]) => (kinds.has(kind) ? [agent] : []))
  if (wanted.length === 0) return false
  const missing = yield* Effect.filter(wanted, agent => Effect.map(isLoaded(agent), loaded => !loaded))
  if (missing.length === 0) return false
  const kernel = yield* Kernel
  return yield* Effect.isSuccess(Participants.asPartOf('ai-accounts')(kernel.invokeEncoded('plugins.enable', { id: runtimesPlugin })))
})

/**
 * Daily-drive P3: a fresh setup adopted the Claude and Codex logins while no picker could use them, because their
 * runtime stayed off, so Explain this project defaulted to a paid API model. Adopting a login whose agent is not loaded
 * turns the runtimes on in the same call (`runtimesEnabled`), and the subscription becomes setup's first start.
 * Best effort: without the plugin manager, or when enabling fails, the adoption stands and setup's own runtimes step asks.
 */
const adoptTurnsRuntimesOn = (agents: Agents) =>
  contribute(accountsAdopt).finalize({
    name: 'turn-runtimes-on',
    map: output =>
      Effect.map(turnRuntimesOnFor(agents, new Set(output.adopted.map(account => account.kind))), enabled =>
        enabled ? { ...output, runtimesEnabled: true } : output,
      ),
  })

/**
 * QA 2026-12-12 #1: `accounts add --kind claude --profile-dir <signed-in profile>` left agent-runtimes off (the picker said
 * "No model can run yet") and told the person to log in again. Adding does adopt's runtimes step, and `next` follows the
 * live status: only an adopted profile can already be signed in, so a fresh one is not probed, and an API-key account
 * is pointed at accounts.status, which checks its secret.
 */
const addTurnsRuntimesOn = (agents: Agents) =>
  contribute(accountsAdd).finalize({
    name: 'turn-runtimes-on',
    map: (output, input) =>
      Effect.gen(function* () {
        const runtimesEnabled = yield* turnRuntimesOnFor(agents, new Set([output.kind]))
        const kernel = yield* Kernel
        if (output.kind === 'api') return { ...output, runtimesEnabled, next: `notre accounts status ${output.id}` }
        const signedIn =
          input.profileDir === undefined
            ? false
            : yield* kernel.invoke(accountsStatus, { account: output.id }).pipe(
                Effect.map(status => status.state === 'authenticated'),
                Effect.orElseSucceed(() => false),
              )

        return { ...output, runtimesEnabled, next: signedIn ? 'notre models list' : `notre accounts sign-in ${output.id}` }
      }),
  })

/** Only where the account store's add and adopt are loaded: a profile without them has nothing to finalize. */
export const adoptRuntimes = (agents: Agents) => [whenLoaded(adoptTurnsRuntimesOn(agents)), whenLoaded(addTurnsRuntimesOn(agents))]
