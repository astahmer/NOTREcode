import { Predicate, Record, type Schema, type SchemaAST, SchemaRepresentation } from 'effect'
import { ProtocolError } from './errors.ts'
import { Sha256 } from './sha256.ts'

const helpTexts = new Set(['title', 'description', 'examples'])
/** Keywords that hold values, copied as they are, and keywords whose keys are names somebody chose. */
const values = new Set(['enum', 'const', 'default', 'required'])
const named = new Set(['properties', 'patternProperties', '$defs'])

const isJsonObject = (value: Schema.Json): value is Schema.JsonObject => Predicate.isObject(value)

const encoder = new TextEncoder()

/** What a contract's JSON Schema documents are made with. */
export class ContractDocument {
  /** No `$id`: the language host rebuilds these documents, and Effect's importer resolves `$defs` only at the root. */
  static readonly standalone = (canonical: SchemaAST.AST) => {
    const document = SchemaRepresentation.toJsonSchemaDocument(SchemaRepresentation.toRepresentation(canonical))
    const definitions = Object.keys(document.definitions).length > 0 ? { $defs: document.definitions } : {}
    return { $schema: 'https://json-schema.org/draft/2020-12/schema', ...document.schema, ...definitions }
  }

  /**
   * A served JSON Schema without its help texts: what a fingerprint is made of, since a text does not change what a call
   * accepts. A field called `description` stays: only the keyword goes. The generator puts the text of a reference or of a
   * field in an `allOf` member of its own (`{ allOf: [{ $ref }, { description }] }`), which goes with it.
   * The recipe is public (README, "Callers in other languages"): callers rebuild the fingerprint from the served schemas.
   */
  static readonly withoutHelp = (schema: Schema.Json): Schema.Json => {
    if (Array.isArray(schema)) return schema.map(ContractDocument.withoutHelp)
    if (!isJsonObject(schema)) return schema
    const kept: Record<string, Schema.Json> = {}
    for (const [key, value] of Object.entries(schema)) {
      if (helpTexts.has(key)) continue
      if (values.has(key)) kept[key] = value
      else if (named.has(key) && isJsonObject(value)) kept[key] = Record.map(value, ContractDocument.withoutHelp)
      else kept[key] = ContractDocument.withoutHelp(value)
    }
    if (!Array.isArray(kept.allOf)) return kept
    const { allOf, ...rest } = kept
    const members = allOf.filter(member => !isJsonObject(member) || Object.keys(member).length > 0)
    if (members.length === 0) return rest
    const [only] = members
    return members.length === 1 && Object.keys(rest).length === 0 && only !== undefined ? only : { ...rest, allOf: members }
  }

  /** SHA-256 of `text` as lowercase hex, in the caller's own task. */
  static readonly textHash = (text: string): string => {
    const hasher = Sha256.hasher()
    hasher.update(encoder.encode(text))
    return hasher.digestHex()
  }
}

/**
 * A contract the client and the server hold in two versions: `local` and `remote` are their fingerprints. It is kept here,
 * not in the client, because no difference shows before this code has loaded.
 */
export class ContractDrift {
  readonly remote: string
  /** What refuses the call, with why the difference is not a safe one. */
  readonly refusal: (reason?: string) => ProtocolError

  constructor(options: { readonly operation: string; readonly local: string; readonly remote: string }) {
    const { operation, local, remote } = options
    this.remote = remote
    this.refusal = reason =>
      new ProtocolError({
        kind: 'contract',
        message: `${operation}: this client's contract (fingerprint ${local}) differs from the server's (${remote})${reason === undefined ? '' : `: ${reason}`}; the call was not sent`,
        hint: `Run the same version of the plugin that defines ${operation} on both sides (compare with operations.contracts { ids: ["${operation}"] } on each), or update the older side.`,
      })
  }
}
