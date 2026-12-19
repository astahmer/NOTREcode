import { agentCodexGuardHook } from '@notrecode/agent-runtime-contracts/accounts'
import { contribute, Verdict } from '@notrecode/kernel/contribution'
import { CallerGrant, callerRootedAtOwner, CurrentInvocation } from '@notrecode/kernel/invocation'
import { Kernel } from '@notrecode/kernel/kernel-service'
import type { Exposure } from '@notrecode/runtime-contracts/exposure'
import { Effect, Option } from 'effect'
import { AccountNotFound, InvalidAccount, localHost } from './contracts.ts'
import { accountsGuardHook, accountsGuardHookRevoke, accountsGuardHookTrust } from './panel-contracts.ts'
import type { Store } from './store.ts'

const lines = ['{account}\tguard {state}\t{codexHome}', '[[hook: {command|default:none}]]', '[[{message|default:}]]', '[[next: {hint|default:}]]']

export const guardHookExposures: ReadonlyArray<Exposure> = [
  { _tag: 'Tool', operation: accountsGuardHook.id, title: 'Codex guard hook', render: { _tag: 'Text', lines } },
  { _tag: 'Tool', operation: accountsGuardHookTrust.id, title: 'Trust the Codex guard hook', render: { _tag: 'Text', lines } },
  { _tag: 'Tool', operation: accountsGuardHookRevoke.id, title: 'Revoke the Codex guard hook', destructive: true, render: { _tag: 'Text', lines } },
]

const refusal = (asking: string) =>
  `only a person at this installation may change which hooks Codex trusts (${asking} asked). Run \`notre accounts guard-hook trust <account>\` yourself, or press Trust in Settings › AI accounts.`

/**
 * Trusting a hook lets it run on every shell command of that Codex home, so only the person at this machine (or a
 * credential the server granted this operation by name) changes it: never an agent, a guest or a project config.
 */
const personOnly = Effect.fn('codex guard hook caller check')(function* (operation: string) {
  const participant = (yield* CurrentInvocation).participant
  if (participant.kind !== 'human') return Verdict.deny(refusal(`${participant.kind} ${participant.id}`))
  if (yield* callerRootedAtOwner) return Verdict.allow
  if ((yield* CallerGrant)?.has(operation) === true) return Verdict.allow

  return Verdict.deny(refusal(`${participant.kind} ${participant.id}`))
})

/** The trust actions on one Codex account, answered by the Codex runtime's `agent.codex.guardHook`. */
export const guardHookContributions = (store: Pick<Store, 'get'>) => {
  const run = Effect.fn('accounts guard hook')(function* (account: string, action: 'status' | 'trust' | 'revoke') {
    const found = yield* store.get(account)
    if (Option.isNone(found))
      return yield* new AccountNotFound({ account, hint: 'List the accounts with `notre accounts list`, or add one with `notre accounts add`.' })
    const stored = found.value.account
    if (stored.kind !== 'codex' || stored.host !== localHost || stored.profileDir === null)
      return yield* new InvalidAccount({
        message: `${account} is not a Codex account on this machine with a home of its own`,
        hint: 'Pick a local Codex account from `notre accounts list`; the guard hook is trusted per Codex home.',
      })
    const codexHome = stored.profileDir
    const kernel = yield* Kernel
    if (Option.isNone(yield* Effect.option(kernel.operation(agentCodexGuardHook.id))))
      return {
        account,
        codexHome,
        state: 'unavailable' as const,
        command: null,
        message: 'no Codex runtime is loaded to ask Codex about its hooks',
        hint: 'Turn the agent runtimes on: `notre plugins enable agent-runtimes`.',
      }
    const status = yield* kernel.invoke(agentCodexGuardHook, { codexHome, action }).pipe(
      Effect.catch(error =>
        Effect.succeed({
          state: 'unavailable' as const,
          command: null,
          message: error.message,
          hint: 'Check that `codex --version` runs, then try again.',
        }),
      ),
    )

    return { account, codexHome, ...status }
  })
  return [
    contribute(accountsGuardHook).impl({ name: 'codex', run: input => run(input.account, 'status') }),
    contribute(accountsGuardHookTrust).admit({ name: 'person-only', guard: () => personOnly(accountsGuardHookTrust.id) }),
    contribute(accountsGuardHookTrust).impl({ name: 'codex', run: input => run(input.account, 'trust') }),
    contribute(accountsGuardHookRevoke).admit({ name: 'person-only', guard: () => personOnly(accountsGuardHookRevoke.id) }),
    contribute(accountsGuardHookRevoke).impl({ name: 'codex', run: input => run(input.account, 'revoke') }),
  ]
}
