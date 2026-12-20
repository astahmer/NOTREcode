import { cliErrors } from './errors.ts'

/** One plugin this installation has off, the command it would have answered, and why it is off. */
export interface OffPlugin {
  readonly id: string
  /** The command a person typed, spelled as the tree spells it (`notre code run`), never an argument. */
  readonly command: string
  /** `solo-off`: a people built-in a solo home leaves out, which `notre sharing start` brings back with the others. */
  readonly state: 'disabled' | 'builtin-off' | 'solo-off'
  /** Found by the plugin's declaration of the typed line itself, not by its first word naming the plugin. */
  readonly declared?: boolean
  /** The declaration's own refusal for this command, its `{home}` already filled in. */
  readonly whenOff?: { readonly message: string; readonly hint: string }
}

/** The refusal for a command whose plugin is off: which plugin, that it is off, and the one command that turns it on. */
export const offPluginFailure = (off: OffPlugin) =>
  off.whenOff === undefined && off.state === 'solo-off'
    ? // Solo by default (M34): the plugin waits for sharing, not for its own switch. `plugins enable` would turn one of
      // the people built-ins on and record a switch; the first Share turns them all on together and records only that.
      cliErrors.failure(
        `the ${off.id} plugin is off while only you use this installation, so ${off.command} is not a command`,
        `Turn on sharing to load it with members, invitations and comments: notre sharing start. See why it is off: notre sharing status.`,
        'unknown_command',
      )
    : off.whenOff === undefined
      ? cliErrors.failure(
          off.state === 'builtin-off'
            ? `the ${off.id} plugin is built in and disabled, so ${off.command} is not a command`
            : `the ${off.id} plugin is disabled, so ${off.command} is not a command`,
          off.state === 'builtin-off'
            ? `Enable it: notre plugins enable ${off.id}. See what it does: notre plugins info ${off.id}.`
            : `Enable it: notre plugins enable ${off.id}. If it will not load, notre plugins history says what its file did, and notre plugins update ${off.id} reinstalls it.`,
          'unknown_command',
        )
      : // A command that declared its own refusal while off answers like it is off in a kernel: its message, its hint, and
        // the code a person gets from the command once its plugin is loaded but off.
        cliErrors.failure(off.whenOff.message, off.whenOff.hint, 'operation_failed')
