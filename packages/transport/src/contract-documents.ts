import { type SchemaAST, SchemaRepresentation } from 'effect'
import { Sha256 } from './sha256.ts'

/** No `$id`: the language host rebuilds these documents, and Effect's importer resolves `$defs` only at the root. */
export const standaloneDocument = (canonical: SchemaAST.AST) => {
  const document = SchemaRepresentation.toJsonSchemaDocument(SchemaRepresentation.toRepresentation(canonical))
  const definitions = Object.keys(document.definitions).length > 0 ? { $defs: document.definitions } : {}
  return { $schema: 'https://json-schema.org/draft/2020-12/schema', ...document.schema, ...definitions }
}

const encoder = new TextEncoder()

/** SHA-256 of `text` as lowercase hex, in the caller's own task. */
export const textHash = (text: string): string => {
  const hasher = Sha256.hasher()
  hasher.update(encoder.encode(text))
  return hasher.digestHex()
}
