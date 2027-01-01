import { SlashAliasTable } from '@notrecode/cli-plugin/slash-commands'
import { Schema } from 'effect'

/** The REPL's settings: its slash aliases live on the shared terminal table, off by default. */
export const CliReplOptions = Schema.Struct({
  aliases: Schema.optionalKey(SlashAliasTable).annotate({
    description:
      'Extra slash command names for the REPL and TUI: an alias name (without the slash) mapped to an existing command name or operation id, for example {"cost":"usage"} makes /cost run /usage. Empty by default: only the built-in names work. A pack turns Claude Code names on here.',
    default: {},
  }),
  look: Schema.optionalKey(Schema.Literals(['bracketed', 'transcript'])).annotate({
    description:
      'How the REPL draws a session. `bracketed`: a one-line banner, a `notre <thread> ›` prompt and bracketed status lines (`[tool fs.read]`, `[done]`). `transcript`: one column read top to bottom, as Claude Code draws it: a welcome block (version, model, folder), a `>` prompt, tool calls as `● tool(argument)` lines with their result under them, the answer after a `●`, a `✻ Working…` line while the model thinks, and no thread ids (`/threads` and `notre threads list` still name them). A change shows from the next REPL start.',
    default: 'bracketed',
  }),
})
export type CliReplOptions = typeof CliReplOptions.Type
