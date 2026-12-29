import { defineOperation } from '@notrecode/kernel/operation'
import { Schema } from 'effect'

const InstructionsResolveInput = Schema.Struct({
  cwd: Schema.String,
  paths: Schema.optionalKey(Schema.Array(Schema.String)),
  workspaceRoot: Schema.optionalKey(Schema.String),
  model: Schema.optionalKey(Schema.String),
  reasoningEffort: Schema.optionalKey(Schema.String),
  files: Schema.optionalKey(Schema.Boolean),
})

const InstructionsResolveDocument = Schema.Struct({
  path: Schema.String,
  scope: Schema.Literals(['global', 'project', 'directory']),
  content: Schema.String,
  reason: Schema.Unknown,
  hash: Schema.String,
  applyTo: Schema.optionalKey(Schema.Array(Schema.String)),
  matched: Schema.optionalKey(Schema.Unknown),
  tools: Schema.optionalKey(Schema.Array(Schema.String)),
})

const InstructionsResolveOutput = Schema.Struct({
  workspaceRoot: Schema.String,
  documents: Schema.Array(InstructionsResolveDocument),
})

export const instructionsResolveStub = defineOperation({
  id: 'instructions.resolve',
  kind: 'query',
  description: 'Existing NOTREcode operation this plugin adds a device instruction document to.',
  input: InstructionsResolveInput,
  output: InstructionsResolveOutput,
})
