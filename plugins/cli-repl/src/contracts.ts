import { SlashAliasTable } from '@notrecode/cli-plugin/slash-commands'
import { Schema } from 'effect'

/** The REPL's settings: its slash aliases live on the shared terminal table, off by default. */
export const CliReplOptions = Schema.Struct({
  aliases: Schema.optionalKey(SlashAliasTable).annotate({
    description:
      'Extra slash command names for the REPL and TUI: an alias name (without the slash) mapped to an existing command name or operation id, for example {"cost":"usage"} makes /cost run /usage. Empty by default: only the built-in names work. A pack turns Claude Code names on here.',
    default: {},
  }),
})
export type CliReplOptions = typeof CliReplOptions.Type
