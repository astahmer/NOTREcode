import { Caller, CliSettings, Confirm, defineCliCommand, failure, Output, render } from '@notrecode/cli-plugin'
import { presentation } from '@notrecode/cli-plugin/presentation'
import { toolsList } from '@notrecode/runtime-contracts/exposure'
import { renderOutput } from '@notrecode/runtime-contracts/render'
import { secretsList } from '@notrecode/runtime-contracts/secrets'
import { secretsRemove, secretsSet } from '@notrecode/runtime-contracts/secret-backends'
import { Effect, Redacted, Schema, Stdio, Stream } from 'effect'
import { Prompt } from 'effect/cli'

const noValue = failure(
  'no secret was given',
  'Pipe the secret on stdin (`printf %s "$KEY" | notre secrets set --for anthropic`), or run the command on a terminal and type it at the prompt.',
)

/** The whole of stdin, with the one newline a pipe adds removed: a key is one line, and the value never comes from a flag. */
const fromStdin = Effect.gen(function* () {
  const stdio = yield* Stdio.Stdio
  const text = yield* Stream.mkString(Stream.decodeText(stdio.stdin)).pipe(
    Effect.mapError(() =>
      failure(
        'stdin could not be read',
        'Pipe the secret in (`printf %s "$KEY" | notre secrets set --for anthropic`), or run the command on a terminal to type it.',
      ),
    ),
  )

  const trimmed = text.endsWith('\n') ? text.slice(0, -1) : text
  return trimmed.endsWith('\r') ? trimmed.slice(0, -1) : trimmed
})

/**
 * The key: a masked prompt on a terminal, the whole of stdin otherwise (and with `--json`, which never prompts). Never a
 * flag: an argument would put the credential in `ps` and the shell's history.
 */
const readValue = Effect.gen(function* () {
  const settings = yield* CliSettings
  const stdio = yield* Stdio.Stdio
  const terminal = !settings.json && (yield* stdio.stdinIsTerminal)
  if (!terminal) {
    const text = yield* fromStdin
    if (text.length === 0) return yield* noValue
    return Redacted.make(text)
  }
  const typed = yield* Prompt.run(Prompt.Password({ message: 'Secret (hidden):' })).pipe(
    Effect.catchTag('QuitError', () =>
      Effect.fail(failure('no secret was typed', 'Run `notre secrets set --for <provider>` again, or pipe the secret on stdin.')),
    ),
  )
  const text = Redacted.value(typed)
  if (text.length === 0) return yield* noValue

  return Redacted.make(text)
})

/** The `secrets.set` input, as the contract declares it, with its fields writable while the flags are applied. */
type SetSecretInput = { -readonly [Key in keyof Schema.Schema.Type<typeof secretsSet.input>]: Schema.Schema.Type<typeof secretsSet.input>[Key] }

/** `notre secrets set [alias] [--for <provider>] [--replace]`: stores a pasted key and says which store took it, where. */
export const set = defineCliCommand({
  args: Schema.Struct({
    alias: Schema.optionalKey(
      Schema.String.annotate({
        description: 'The alias to store it under (default: derived from --for, `anthropic` becoming ANTHROPIC_API_KEY, with _2 while taken).',
      }),
    ),
  }),
  flags: Schema.Struct({
    for: Schema.optionalKey(
      Schema.String.annotate({ description: 'The provider the secret belongs to: the alias is derived from it (`anthropic` → ANTHROPIC_API_KEY).' }),
    ),
    replace: Schema.optionalKey(
      Schema.Boolean.annotate({ description: 'Overwrite an alias this installation already stores (default: refuse, and name --replace).' }),
    ),
  }),
  run: ({ args, flags }) =>
    Effect.gen(function* () {
      const caller = yield* Caller
      const out = yield* Output
      const value = yield* readValue
      // Built field by field: an absent alias or provider is absent from the input, never `undefined` in it.
      const input: SetSecretInput = { value }
      if (args.alias !== undefined) input.alias = args.alias
      if (flags.for !== undefined) input.for = flags.for
      if (flags.replace === true) input.replace = true
      const stored = yield* caller.invoke(secretsSet, input)
      yield* render(stored, out.line(`Stored as ${stored.reference} in ${stored.store}: ${stored.location}.`))
    }),
})

/** `notre secrets remove <alias> --yes`: deletes a stored alias; asks first, and fails closed without an answer. */
export const remove = defineCliCommand({
  args: Schema.Struct({
    alias: Schema.String.annotate({ description: 'The alias to delete (`notre secrets backends` says which store holds it).' }),
  }),
  flags: Schema.Struct({
    yes: Schema.optionalKey(Schema.Boolean.annotate({ description: 'Delete without asking; required without a terminal.' })),
  }),
  run: ({ args, flags }) =>
    Effect.gen(function* () {
      const caller = yield* Caller
      const confirm = yield* Confirm
      const out = yield* Output
      const accepted = yield* confirm({
        yes: flags.yes === true,
        question: `Delete ${args.alias} from this machine’s secret store?`,
        unattended: {
          message: `removing ${args.alias} needs --yes when nobody can be asked (stdin is not a terminal, or --json)`,
          hint: `Run \`notre secrets remove ${args.alias} --yes\` to delete it, or \`notre secrets backends\` to see which store holds it.`,
        },
      })
      if (!accepted) return yield* failure(`${args.alias} was not removed`, 'Nothing changed. Run the command again when you want it gone.')
      const input: Schema.Schema.Type<typeof secretsRemove.input> = { alias: args.alias, confirm: true }
      const removed = yield* caller.invoke(secretsRemove, input)
      yield* render(removed, out.line(`Removed ${removed.alias} from ${removed.store}.`))
    }),
})

/**
 * `notre secrets`: the aliases this installation references, whether each is set and where it is used. The text is the
 * exposure's own rendering for `secrets.list` (read from the cached command manifest, never a second format), and
 * `--json` prints the report. It stays on this machine (`capabilities: []`, `localOnly`): the report names this
 * installation's configuration and the stores it keeps values in, so `notre secrets set --remote` stores a key on a
 * server while the list beside it never leaves here.
 */
export const list = defineCliCommand({
  args: Schema.Struct({}),
  flags: Schema.Struct({}),
  run: () =>
    Effect.gen(function* () {
      const caller = yield* Caller
      const out = yield* Output
      const report = yield* caller.invoke(secretsList, {})
      // The exposure's own rendering for `secrets.list`, from the generation that just answered: one declaration, one
      // rendering, the same text the generated command printed. No rendering means the row count, and --json has rows.
      const listed = yield* caller.invoke(toolsList, {})
      const rendered = listed.tools.find(tool => tool.operation === secretsList.id)?.render
      // Nothing to list: what is empty and the one command that fills it, rather than a sentence explaining where a
      // `secret:ALIAS` reads its value — that is `notre help secrets`'s to say.
      const empty = report.secrets.length === 0 && report.problems.length === 0
      const spec = empty || rendered === undefined ? undefined : renderOutput({ spec: rendered, output: report })
      const lines = spec?.lines
      const human = empty
        ? Effect.forEach(
            presentation.emptyState({ subject: 'no secret references', next: { command: 'notre config set <key> secret:ALIAS' } }),
            text => out.line(text),
            { discard: true },
          )
        : lines === undefined
          ? out.line(`${report.secrets.length} secret references, ${report.problems.length} problems; \`--json\` prints every row.`)
          : Effect.forEach(lines, line => (line.status ? out.status(line.text) : out.line(line.text)), { discard: true })
      yield* render(report, human)
    }),
})
