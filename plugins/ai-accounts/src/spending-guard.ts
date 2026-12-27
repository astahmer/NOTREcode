import { Verdict } from '@notrecode/kernel/contribution'
import { callerIsPerson, callerRootedAtOwner } from '@notrecode/kernel/invocation'
import { Effect } from 'effect'

/** The switches that let an account cost more than its plan, as a call that adds or updates an account names them. */
interface SpendingSwitches {
  readonly useFullyBeforeAnnouncedReset?: boolean
  readonly maximumWindow?: string
  readonly maximumPercent?: number
  readonly clearMaximum?: boolean
  readonly allowExtraUsage?: boolean | undefined
  readonly spendCredit?: boolean | undefined
}

/** The refusal is a command the owner copies, so only a plain account name is ever put in it. */
const named = (account: string | undefined) => (account !== undefined && /^[\w.:@-]+$/u.test(account) ? account : '<account>')

/**
 * Switching on spending beyond a plan is the owner's own decision: a person at their own credential, acting for nobody.
 * An agent, its shell, a trigger or a plan is refused even when the owner started it, and so is a granted token, whatever
 * its grant names: an agent could mint one. Switching off, and every other field, stays open to whoever may make the call.
 */
export const spendingIsForAPerson = (account: string | undefined, switches: SpendingSwitches, before?: number): Effect.Effect<Verdict> => {
  if (switches.useFullyBeforeAnnouncedReset !== undefined) {
    return Effect.map(Effect.all([callerIsPerson, callerRootedAtOwner]), ([person, owner]) =>
      person && owner ? Verdict.allow : Verdict.deny('Only the owner can change Use fully before an announced reset in AI accounts.'),
    )
  }
  const flags = [...(switches.allowExtraUsage === true ? ['--allow-extra-usage'] : []), ...(switches.spendCredit === true ? ['--spend-credit'] : [])]
  if (switches.maximumWindow !== undefined && flags.length === 0) {
    const window = switches.maximumWindow
    const after = switches.clearMaximum ? 'No maximum' : `Up to ${switches.maximumPercent}%`
    if (Object.keys(switches).some(key => !['account', 'maximumWindow', 'maximumPercent', 'clearMaximum'].includes(key)))
      return Effect.succeed(Verdict.deny('Request the maximum separately from other account edits.'))
    return Effect.map(Effect.all([callerIsPerson, callerRootedAtOwner]), ([person, owner]) =>
      person && owner
        ? Verdict.allow
        : Verdict.ask(`Change the ${window} maximum for ${named(account)}?`, {
            title: `Change the maximum for ${named(account)}`,
            target: `accounts:${account}:${window}`,
            stamp: JSON.stringify([switches, before]),
            rows: [{ label: window, now: before === undefined ? 'No maximum' : `Up to ${before}%`, after }],
            notes: ['Work already running can go slightly past the maximum.'],
          }),
    )
  }
  if (flags.length === 0) return Effect.succeed(Verdict.allow)

  return Effect.map(Effect.all([callerIsPerson, callerRootedAtOwner]), ([person, owner]) =>
    person && owner
      ? Verdict.allow
      : Verdict.deny(
          `only the owner may switch on spending beyond a plan, in person: ask them to run \`notre accounts update ${named(account)} ${flags.join(' ')}\`. Anything else in this call works without that switch`,
        ),
  )
}

/** Whether threads may use a lane is a person's step, off as well as on: an agent asks for it, it never flips the switch. */
export const vibeLaneIsForAPerson = (account: string, change: { readonly runVibe?: boolean | undefined }): Effect.Effect<Verdict> => {
  if (change.runVibe === undefined) return Effect.succeed(Verdict.allow)
  const flag = change.runVibe ? '--run-vibe' : '--no-run-vibe'

  return Effect.map(Effect.all([callerIsPerson, callerRootedAtOwner]), ([person, owner]) =>
    person && owner
      ? Verdict.allow
      : Verdict.deny(
          `only the owner may turn an account's Vibe turns on or off, in person: ask them to run \`notre accounts update ${named(account)} ${flag}\`. Anything else in this call works without that switch`,
        ),
  )
}
