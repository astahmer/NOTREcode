import { Schema, SchemaRepresentation } from 'effect'

/**
 * A plugin's page commands, server side: the input contract its channels decode, from its Effect Schema. Its own
 * module: the JSON Schema encoder it reaches must never load with the page, which imports `./ui.ts`.
 */
const JsonObject = Schema.Record(Schema.String, Schema.Json)

/**
 * A page command's input contract as the JSON Schema `PageCommand.input` holds, from the Effect Schema its plugin
 * declares: the web decodes it back into a Schema, so every channel (palette, WebMCP, replay) validates the same input.
 */
const pageCommandInput = (schema: Schema.Struct<Schema.Struct.Fields>) => {
  const document = SchemaRepresentation.toJsonSchemaDocument(SchemaRepresentation.toRepresentation(Schema.toCodecJson(schema).ast))
  const definitions = Object.keys(document.definitions).length === 0 ? {} : { $defs: document.definitions }
  // An empty Struct encodes as "anything but null" (`{ not: { type: 'null' } }`), which no channel can read back as an
  // object: a command that takes no input still takes an object.
  const object = Object.keys(schema.fields).length === 0 ? { type: 'object', properties: {}, additionalProperties: true } : document.schema
  return Schema.decodeUnknownSync(JsonObject)({ ...object, ...definitions })
}

export class PageCommands {
  static readonly input = pageCommandInput
}
