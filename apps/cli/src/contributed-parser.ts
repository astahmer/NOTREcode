import type { CliSyntax } from '@notrecode/cli-plugin'
import type { ContributedValues } from './contributed.ts'
import { fieldForms } from '@notrecode/runtime-contracts/field-forms'
import { type FieldSpec, fieldsOf } from '@notrecode/runtime-contracts/schema-fields'
import { Config, Effect, Option, Schema } from 'effect'
import { Argument, Flag } from 'effect/cli'
import { cliErrors } from './errors.ts'
import { flagOf } from './exposed/commands.ts'

/** effect/cli hands over its parsed flag values; this names them as JSON at the boundary, so a command never sees `unknown`. */
const decodeOptionalJson = Schema.decodeUnknownSync(Schema.UndefinedOr(Schema.Json))
const jsonValue = <T>(value: T): Schema.Json | undefined => decodeOptionalJson(value)

const scalarArgument = (field: FieldSpec): Argument.Argument<unknown> => {
  switch (field.type) {
    case 'integer':
      return Argument.Int(field.flag)
    case 'number':
      return Argument.Finite(field.flag)
    case 'choice': {
      const [first, ...rest] = field.choices
      return first === undefined ? Argument.String(field.flag) : Argument.Literals(field.flag, [first, ...rest])
    }
    case 'boolean':
      return Argument.map(Argument.Literals(field.flag, ['true', 'false']), value => value === 'true')
    case 'string':
    case 'json':
      return Argument.String(field.flag)
  }
}

const argumentOf = (field: FieldSpec, env: string | undefined): Argument.Argument<Schema.Json | undefined> => {
  const described = Argument.withDescription(scalarArgument(field), field.description)
  const scalar = env === undefined ? described : Argument.withFallbackConfig(Config.String(env))(described)
  if (field.repeated) return Argument.map(Argument.atLeast(scalar, field.required ? 1 : 0), values => jsonValue(values.length === 0 ? undefined : values))
  return field.required ? Argument.map(scalar, jsonValue) : Argument.map(Argument.optional(scalar), value => jsonValue(Option.getOrUndefined(value)))
}

const JsonText = Schema.fromJsonString(Schema.Json)
interface ParsedField {
  readonly field: FieldSpec
  readonly value: Schema.Json | undefined
}

/** Keeps the values effect/cli parsed: an absent flag is undefined, never a group member. */
const present = (fields: ReadonlyArray<ParsedField>): ReadonlyArray<{ readonly field: FieldSpec; readonly value: Schema.Json }> =>
  fields.filter((each): each is { readonly field: FieldSpec; readonly value: Schema.Json } => each.value !== undefined)

const groupedInput = (all: ReadonlyArray<ParsedField>): Schema.Json => {
  const fields = present(all)
  const names = [...new Set(fields.map(({ field }) => field.key[0]))]
  return Object.fromEntries(
    names.flatMap(name => {
      if (name === undefined) return []
      const matching = fields.filter(({ field }) => field.key[0] === name)
      const leaf = matching.find(({ field }) => field.key.length === 1)
      return [
        [
          name,
          leaf === undefined ? groupedInput(matching.map(each => ({ field: { ...each.field, key: each.field.key.slice(1) }, value: each.value }))) : leaf.value,
        ],
      ]
    }),
  )
}

const inputOf = (fields: ReadonlyArray<FieldSpec>, values: Readonly<Record<string, Schema.Json | undefined>>, usage: string) =>
  Effect.forEach(
    fields.filter(field => values[field.flag] !== undefined),
    field => {
      const value = values[field.flag]
      const refused = fieldForms.refused(
        field.forms,
        [value].flat().filter(each => typeof each === 'string'),
      )
      if (refused !== undefined) return Effect.fail(cliErrors.failure(`${field.flag} does not take "${refused.value}"`, refused.hint, 'invalid_value'))
      if (field.type !== 'json' || typeof value !== 'string') return Effect.succeed({ field, value })
      return Schema.decodeUnknownEffect(JsonText)(value).pipe(
        Effect.map(parsed => ({ field, value: parsed })),
        Effect.mapError(error =>
          cliErrors.failure(`${field.flag} is not JSON: ${error.message}`, `Run \`${usage} --help\` for its arguments and flags.`, 'invalid_value'),
        ),
      )
    },
  ).pipe(Effect.map(groupedInput))

export const parserFor = (syntax: CliSyntax) => {
  const args = fieldsOf(syntax.args, 'argument')
  const flags = fieldsOf(syntax.flags)
  const env = syntax.env ?? {}
  const aliases = syntax.flagAliases ?? {}
  const aliasesOf = (field: FieldSpec) => aliases[field.key.join('.')] ?? []
  return {
    /** The flags a word follows: every one but the booleans, whose neighbour is a flag of its own (`--yes -q`). */
    values: new Set(flags.filter(field => field.type !== 'boolean').map(field => field.flag)),
    /**
     * Every word this command answers to as a flag: each `--name` and its `--no-` form (a boolean reads both), and each
     * alias — one letter is `-f`, a whole word is `--word`. A word this says is a flag is never taken as another flag's
     * value, so `notre x --title --dry-run` stays the usage error it was.
     */
    declared: new Set(
      flags.flatMap(field => [`--${field.flag}`, `--no-${field.flag}`, ...aliasesOf(field).map(alias => (alias.length === 1 ? `-${alias}` : `--${alias}`))]),
    ),
    // An argument's environment fallback is declared per Schema field name; a field the row does not name has none.
    args: Object.fromEntries(args.map(field => [field.flag, argumentOf(field, env[field.key.join('.')])])),
    // A flag's short spellings too: `{ follow: ['f'] }` makes `-f` the flag, as a hand-written `Flag.withAlias` did.
    flags: Object.fromEntries(flags.map(field => [field.flag, Flag.map(flagOf(field, aliases[field.key.join('.')] ?? [], false), jsonValue)])),
    input: (values: ContributedValues, usage: string) => Effect.all({ args: inputOf(args, values.args, usage), flags: inputOf(flags, values.flags, usage) }),
  }
}
