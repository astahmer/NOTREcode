import type { CliAnswer, CliQuestion } from './process.ts'
import { Option, Schema } from 'effect'

/** One form field an MCP server asks for: the only form a notrecode question can fill, one value of a known type. */
const FormField = Schema.Struct({
  type: Schema.optionalKey(Schema.String),
  title: Schema.optionalKey(Schema.String),
  description: Schema.optionalKey(Schema.String),
  enum: Schema.optionalKey(Schema.Array(Schema.String)),
})

/** The schema of the form an MCP server's elicitation carries. */
export const McpFormSchema = Schema.Struct({ properties: Schema.optionalKey(Schema.Record(Schema.String, FormField)) })

interface McpFormAsk {
  /** The MCP server that asks. */
  readonly server: string
  readonly message?: string | undefined
  readonly schema?: typeof McpFormSchema.Type | undefined
}

/** The typed content one answer becomes, or none when the answer does not read as the field's type. */
const fieldValue = (field: typeof FormField.Type, text: string): Option.Option<Schema.Json> => {
  if (field.type === 'number' || field.type === 'integer') {
    const value = Number(text)
    return Number.isFinite(value) && (field.type === 'number' || Number.isInteger(value)) ? Option.some(value) : Option.none()
  }
  if (field.type === 'boolean') return text === 'true' || text === 'false' ? Option.some(text === 'true') : Option.none()
  return Option.some(text)
}

/** A waiting call's id, which the server makes at random. */
const callId = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/

/** An MCP server's form as a notrecode question, for every CLI that passes one on. */
export class McpForm {
  /** What the MCP server is told when nobody filled its form. */
  static readonly declined = { action: 'decline', content: null } as const

  /** The only field the form has under `name`, and the values it allows. */
  static readonly only = (ask: McpFormAsk) => {
    const [first, ...others] = Object.entries(ask.schema?.properties ?? {})

    return first === undefined || others.length > 0 ? Option.none() : Option.some({ name: first[0], field: first[1] })
  }

  /** The id of NOTREcode's own call that waits for a person, when that is what the form says (`CardApprovals`). */
  static readonly waitingCall = (ask: McpFormAsk): string | undefined => {
    const only = Option.getOrUndefined(McpForm.only(ask))
    const [id, ...others] = only?.name === 'approval' ? (only.field.enum ?? []) : []

    return id !== undefined && others.length === 0 && callId.test(id) ? id : undefined
  }

  /** The question a one-field form asks; none for any other form, because no notrecode surface can fill it. */
  static readonly question = (ask: McpFormAsk): Option.Option<CliQuestion> =>
    Option.map(McpForm.only(ask), ({ name, field }) => ({
      question: `${ask.server} asks: ${ask.message ?? field.title ?? name}`,
      options: (field.enum ?? (field.type === 'boolean' ? ['true', 'false'] : [])).map(label => ({ label })),
      allowCustom: field.enum === undefined && field.type !== 'boolean',
    }))

  /** What the MCP server is told: the answer as the field's value, or a decline when there is none it can read. */
  static readonly answer = (ask: McpFormAsk, answer: CliAnswer | undefined) => {
    const text = answer?.withdrawn === true ? undefined : (answer?.selected[0] ?? answer?.custom)
    if (text === undefined || text === null) return McpForm.declined

    return Option.match(
      Option.flatMap(McpForm.only(ask), ({ name, field }) => Option.map(fieldValue(field, text), value => ({ [name]: value }))),
      { onNone: () => McpForm.declined, onSome: content => ({ action: 'accept' as const, content }) },
    )
  }
}
