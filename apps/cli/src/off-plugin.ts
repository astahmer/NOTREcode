import { cliErrors } from './errors.ts'
import type { OffReason } from './exposed/plugin-state.ts'

/** One plugin this installation has off, the command it would have answered, and why it is off. */
export interface OffPlugin {
  readonly id: string
  /** The command a person typed, spelled as the tree spells it (`notre code run`), never an argument. */
  readonly command: string
  readonly state: 'disabled' | 'builtin-off'
  /**
   * Why a built-in is off beyond its own switch, and the command that changes that: a people built-in on a solo home is
   * off like any built-in (PR #82 review 2, point 1), and `notre sharing start` turns it on with the other people plugins;
   * one whose requirement is switched off by hand comes back with that requirement's own switch.
   */
  readonly reason?: OffReason
  /** Found by the plugin's declaration of the typed line itself, not by its first word naming the plugin. */
  readonly declared?: boolean
  /** The declaration's own refusal for this command, its `{home}` already filled in. */
  readonly whenOff?: { readonly message: string; readonly hint: string }
}

/**
 * The refusal for a command whose plugin is off: which plugin, that it is off and why, and what turns it on. A people
 * built-in a solo home leaves out reads as any built-in that is off, with the reason and `notre sharing start` beside its
 * own switch: `notre plugins enable <id>` turns that plugin on alone (with what it requires), and only Share turns
 * sharing on, which loads every people built-in together.
 */
export const offPluginFailure = (off: OffPlugin) =>
  off.whenOff !== undefined
    ? // A command that declared its own refusal while off answers like it is off in a kernel: its message, its hint, and
      // the code a person gets from the command once its plugin is loaded but off.
      cliErrors.failure(off.whenOff.message, off.whenOff.hint, 'operation_failed')
    : off.reason?.kind === 'requires'
      ? // Its own switch is on: turning it on again changes nothing, the plugin it requires is what was switched off.
        cliErrors.failure(
          `the ${off.id} plugin is built in and off because ${off.reason.why}, so ${off.command} is not a command`,
          `Enable ${off.reason.plugin}, which ${off.id} requires: ${off.reason.command}. See what it does: notre plugins info ${off.reason.plugin}.`,
          'unknown_command',
        )
      : cliErrors.failure(
          off.state === 'builtin-off'
            ? `the ${off.id} plugin is built in and disabled${off.reason === undefined ? '' : ` while ${off.reason.why}`}, so ${off.command} is not a command`
            : `the ${off.id} plugin is disabled, so ${off.command} is not a command`,
          off.state === 'builtin-off'
            ? `Enable it: notre plugins enable ${off.id}.${off.reason === undefined ? '' : ` Or share this installation, which turns it on with the other people plugins: ${off.reason.command}.`} See what it does: notre plugins info ${off.id}.`
            : `Enable it: notre plugins enable ${off.id}. If it will not load, notre plugins history says what its file did, and notre plugins update ${off.id} reinstalls it.`,
          'unknown_command',
        )
