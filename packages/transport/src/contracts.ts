import type { AnyOperation } from '@notrecode/kernel/operation'
import { Effect, Schema } from 'effect'

/**
 * Operation contracts as JSON Schema with a fingerprint (ported from `poc/interop`, moved here from
 * `@notrecode/language-host/manifest`, which re-exports it): the compatibility key `operations.contracts` serves and the
 * transport handshake compares. Browser-safe: Effect Schema and SHA-256 only.
 */
export const OperationContract = Schema.Struct({
  id: Schema.String,
  kind: Schema.Literals(['query', 'mutation', 'stream', 'subscription']),
  description: Schema.optionalKey(Schema.String),
  /** Hash of the wire contract: changes iff a peer or a plugin in another language must re-check compatibility. */
  fingerprint: Schema.String,
  /** Self-contained JSON Schema (draft 2020-12) resources: `$defs` resolve against each document's root. */
  input: Schema.JsonObject,
  output: Schema.JsonObject,
  error: Schema.optionalKey(Schema.JsonObject),
})
export type OperationContract = typeof OperationContract.Type

/** The manifest as a Schema, so it crosses every channel as the output of `operations.contracts`. */
export const ContractManifestSchema = Schema.Struct({
  manifestVersion: Schema.Literal(1),
  /** Payloads are the canonical JSON form of each Effect Schema (`Schema.toCodecJson`), which these JSON Schemas describe. */
  encoding: Schema.Literal('effect-canonical-json'),
  operations: Schema.Array(OperationContract),
})
export type ContractManifest = typeof ContractManifestSchema.Type

const jsonObject = Schema.decodeUnknownSync(Schema.JsonObject)

/**
 * The compiler and the hash, a chunk of their own so a browser boot does not carry them, held once loaded: from then on a
 * fingerprint finishes in the caller's own task. WebCrypto answers in a later one, and an operation's first call waits
 * for its fingerprint, so a busy page sent `agent.run` half a second late. The hash is pure for that reason, which also
 * serves a page over plain HTTP, where the browser has no `crypto.subtle`.
 */
type Compiler = typeof import('./contract-documents.ts')
let loadedCompiler: Compiler | undefined
const compiler: Effect.Effect<Compiler> = Effect.suspend(() =>
  loadedCompiler === undefined
    ? Effect.tap(
        Effect.promise(() => import('./contract-documents.ts')),
        loaded =>
          Effect.sync(() => {
            loadedCompiler = loaded
          }),
      )
    : Effect.succeed(loadedCompiler),
)

const contractOf = Effect.fn('contract export')(function* (operation: AnyOperation) {
  // Compile the same canonical JSON AST as Schema.toJsonSchemaDocument without pulling the compiler into browser boot.
  const documents = yield* compiler
  // The generator emits keys deterministically, so plain JSON.stringify is a stable hash input.
  const fingerprintOf = (parts: typeof Schema.JsonObject.Type) => documents.textHash(JSON.stringify(parts)).slice(0, 16)

  const standalone = (schema: Schema.Top) => jsonObject(documents.standaloneDocument(Schema.toCodecJson(schema).ast))
  const input = standalone(operation.input)
  const output = standalone(operation.output)
  const error = operation.error === undefined ? undefined : standalone(operation.error)
  return {
    id: operation.id,
    kind: operation.kind,
    ...(operation.description === undefined ? {} : { description: operation.description }),
    fingerprint:
      error === undefined
        ? fingerprintOf({ id: operation.id, kind: operation.kind, input, output })
        : fingerprintOf({ id: operation.id, kind: operation.kind, input, output, error }),
    input,
    output,
    ...(error === undefined ? {} : { error }),
  } satisfies OperationContract
})

/**
 * The language-neutral description of operations: JSON Schema draft 2020-12 per input, output and error, with a
 * fingerprint as the compatibility key. What a plugin in another language reads to call or implement an operation,
 * and the same documents its hello sends back.
 */
export const contractManifest = (operations: ReadonlyArray<AnyOperation>) =>
  Effect.map(
    Effect.forEach(
      [...operations].sort((left, right) => left.id.localeCompare(right.id)),
      contractOf,
    ),
    (contracts): ContractManifest => ({ manifestVersion: 1, encoding: 'effect-canonical-json', operations: contracts }),
  )

/** Fingerprints are pure in the definition object, so each one is computed once per process. */
const fingerprints = new WeakMap<AnyOperation, string>()

/** The contract fingerprint of one operation, as `operations.contracts` reports it; cached per definition. */
export const contractFingerprint = (operation: AnyOperation): Effect.Effect<string> => {
  const cached = fingerprints.get(operation)
  if (cached !== undefined) return Effect.succeed(cached)
  return contractOf(operation).pipe(
    Effect.map(contract => {
      fingerprints.set(operation, contract.fingerprint)
      return contract.fingerprint
    }),
  )
}
