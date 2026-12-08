import { Schema } from 'effect'

/**
 * A pasted secret (an API key, a printer's access code) as a `Redacted` string whose description reaches every JSON
 * Schema: the generated CLI flag's help, the agent tool and the MCP tool. Effect writes a transformation's JSON Schema
 * from its encoded side, so `RedactedFromValue(Schema.String).annotate({ description })` (and `.annotateKey`) loses
 * the text; here it rides on the encoded string too.
 */
export const RedactedString = (description: string) => Schema.RedactedFromValue(Schema.String.annotate({ description })).annotate({ description })
