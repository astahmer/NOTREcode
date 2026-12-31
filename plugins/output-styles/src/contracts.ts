import { defineOperation } from '@notrecode/kernel/operation'
import { Schema } from 'effect'

/** Where an output style came from, from the lowest precedence to the highest. */
export const OutputStyleOrigin = Schema.Literals(['builtin', 'user', 'project'])
export type OutputStyleOrigin = typeof OutputStyleOrigin.Type

export const OutputStyleSummary = Schema.Struct({
  name: Schema.String,
  description: Schema.String,
  origin: OutputStyleOrigin.annotate({
    description: '`builtin` ships with the plugin, `user` is in ~/.claude/output-styles and `project` is in the trusted project’s .claude/output-styles.',
  }),
  path: Schema.NullOr(Schema.String).annotate({ description: 'The Markdown file the style loaded from, or null for a built-in style.' }),
})
export type OutputStyleSummary = typeof OutputStyleSummary.Type

export const OutputStyleDetail = Schema.Struct({
  ...OutputStyleSummary.fields,
  content: Schema.String.annotate({ description: 'The style’s body, without its front matter: the text that joins the system prompt.' }),
})
export type OutputStyleDetail = typeof OutputStyleDetail.Type

export class OutputStyleNotFound extends Schema.TaggedError<OutputStyleNotFound>()('OutputStyleNotFound', {
  name: Schema.String,
  message: Schema.String,
  hint: Schema.String,
}) {}

const ProjectInput = Schema.optionalKey(Schema.String).annotate({
  description: 'Project folder whose .claude/output-styles are read (trusted projects only). Defaults to the runtime’s project.',
})

export const outputStylesList = defineOperation({
  id: 'outputStyles.list',
  kind: 'query',
  exposure: ['default'],
  version: '1',
  callsOthersById: ['trust.status'],
  description:
    'Output styles: named blocks of system-prompt text that change how the agent writes. Lists the built-in styles, the person’s ~/.claude/output-styles and the trusted project’s .claude/output-styles, with notes for anything skipped. Read one with outputStyles.get.',
  input: Schema.Struct({
    project: ProjectInput,
    query: Schema.optionalKey(Schema.String).annotate({ description: 'Keep the styles whose name or description contains this text, ignoring case.' }),
  }),
  output: Schema.Struct({
    styles: Schema.Array(OutputStyleSummary),
    diagnostics: Schema.Array(Schema.String).annotate({
      description: 'Notes about project styles skipped (for example an untrusted project) and an unknown configured style.',
    }),
  }),
})

export const outputStylesGet = defineOperation({
  id: 'outputStyles.get',
  kind: 'query',
  exposure: ['default'],
  version: '1',
  callsOthersById: ['trust.status'],
  description:
    'One output style’s description and body: the text that joins the system prompt when its name is set as output-styles.style. outputStyles.list shows which styles exist.',
  input: Schema.Struct({
    name: Schema.String.annotate({ description: 'The style’s name, as outputStyles.list shows it.' }),
    project: ProjectInput,
  }),
  output: OutputStyleDetail,
  error: OutputStyleNotFound,
})

export const operations = [outputStylesList, outputStylesGet] as const
