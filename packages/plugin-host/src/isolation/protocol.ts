import { bands, strengths } from '@notrecode/kernel/contribution'
import { ProposedChange } from '@notrecode/kernel/errors'
import { participantKinds, scopeLevels } from '@notrecode/kernel/vocabulary'
import { Effect, Schema } from 'effect'

/**
 * What the user granted an isolated plugin, resolved to absolute paths by the plugin manager. `read` and `write` become
 * `--allow-fs-read` / `--allow-fs-write`, `childProcess` becomes `--allow-child-process`; `secrets` and `operations`
 * are checked by the host on every request. Without `net` the child runs under an OS wrapper that denies the network,
 * which Node 24's permission model cannot (see the README's isolation section).
 */
export const IsolationGrant = Schema.Struct({
  read: Schema.Array(Schema.String),
  write: Schema.Array(Schema.String),
  childProcess: Schema.Boolean,
  net: Schema.Boolean,
  /** Secret aliases (`GITHUB`, not `secret:GITHUB`). */
  secrets: Schema.Array(Schema.String),
  /** Operation ids or `prefix.*` patterns the plugin may invoke. */
  operations: Schema.Array(Schema.String),
})
export type IsolationGrant = typeof IsolationGrant.Type

/** The `isolated` export of a generated shim: the plugin to run in a child, and what it may do there. */
export const IsolatedSpec = Schema.Struct({
  id: Schema.String,
  version: Schema.String,
  /** The plugin's content directory, relative to the shim's directory: the child may read all of it. */
  root: Schema.String,
  /** The entry module, relative to `root`. */
  entry: Schema.String,
  grant: IsolationGrant,
})
export type IsolatedSpec = typeof IsolatedSpec.Type

const ScopeRef = Schema.Struct({ level: Schema.Literals(scopeLevels), id: Schema.String })
const Match = Schema.Struct({
  keys: Schema.optionalKey(Schema.Array(Schema.String)),
  participant: Schema.optionalKey(Schema.Union([Schema.Literals(participantKinds), Schema.Struct({ id: Schema.String })])),
})

const Phase = Schema.Literals(['admit', 'prepare', 'around', 'impl', 'finalize', 'observe'])

/** A contribution as the child declares it: everything the kernel orders and selects by, nothing it runs. */
export const ContributionMeta = Schema.Struct({
  index: Schema.Int,
  operationId: Schema.String,
  phase: Phase,
  name: Schema.String,
  scope: Schema.optionalKey(ScopeRef),
  match: Schema.optionalKey(Match),
  band: Schema.optionalKey(Schema.Literals(bands)),
  before: Schema.optionalKey(Schema.Array(Schema.String)),
  after: Schema.optionalKey(Schema.Array(Schema.String)),
  strength: Schema.optionalKey(Schema.Literals(strengths)),
  overrides: Schema.optionalKey(Schema.Array(Schema.String)),
  /** Declared through `whenLoaded` / `contributeEach`: the host registers it only when its operation is in the generation. */
  conditional: Schema.optionalKey(Schema.Boolean),
})
export type ContributionMeta = typeof ContributionMeta.Type

/** An operation the isolated plugin defines. The host registers it with JSON contracts; the child validates with the real Schemas. */
export const OperationMeta = Schema.Struct({
  id: Schema.String,
  kind: Schema.Literals(['query', 'mutation', 'stream', 'subscription']),
  description: Schema.optionalKey(Schema.String),
  version: Schema.optionalKey(Schema.String),
  /** JSON Schema of the real input and output, so tools.list, MCP and generated `notre` flags describe the operation. */
  inputSchema: Schema.optionalKey(Schema.Record(Schema.String, Schema.Json)),
  outputSchema: Schema.optionalKey(Schema.Record(Schema.String, Schema.Json)),
})
export type OperationMeta = typeof OperationMeta.Type

/** How one remote call ended. `Failure` holds the typed error in its encoded form; a `Defect` is a bug, never a typed failure. */
export const RemoteExit = Schema.Union([
  Schema.TaggedStruct('Success', { value: Schema.Json }),
  Schema.TaggedStruct('Failure', { error: Schema.Json }),
  Schema.TaggedStruct('Defect', { message: Schema.String }),
])
export type RemoteExit = typeof RemoteExit.Type

/** One phase call the host asks the child to run. Values are in the operation's JSON-encoded form. */
export const RunCall = Schema.Union([
  Schema.TaggedStruct('Guard', { input: Schema.Json }),
  Schema.TaggedStruct('Prepare', { input: Schema.Json }),
  Schema.TaggedStruct('Around', { input: Schema.Json }),
  Schema.TaggedStruct('Impl', { input: Schema.Json, previous: Schema.Boolean }),
  Schema.TaggedStruct('Finalize', { output: Schema.Json, input: Schema.Json }),
  Schema.TaggedStruct('Observe', { event: Schema.Json }),
])
export type RunCall = typeof RunCall.Type

/** What the child asks the host while one of its calls runs (`run`), or during setup (`run: 0`). */
export const AskRequest = Schema.Union([
  Schema.TaggedStruct('Invoke', { operationId: Schema.String, input: Schema.Json }),
  /** `around`'s `next` or `impl`'s `previous` of run `run`. */
  Schema.TaggedStruct('Next', { input: Schema.Json }),
  Schema.TaggedStruct('Secret', { ref: Schema.String }),
  Schema.TaggedStruct('Settings', {}),
  /**
   * Whether the host serves `operationId` to this plugin, before the plugin calls it: what `Kernel.operation` answers in
   * the child, so a producer's "is a receiver loaded" check (`NotificationKinds.publish`) reads the host, not the child's
   * own operations, which never include another plugin's.
   */
  Schema.TaggedStruct('Lookup', { operationId: Schema.String }),
])
export type AskRequest = typeof AskRequest.Type

export const HostFrame = Schema.Union([
  Schema.Struct({ t: Schema.Literal('init'), id: Schema.String, entry: Schema.String }),
  Schema.Struct({ t: Schema.Literal('run'), id: Schema.Int, contribution: Schema.Int, call: RunCall }),
  Schema.Struct({ t: Schema.Literal('answer'), id: Schema.Int, exit: RemoteExit }),
  Schema.Struct({ t: Schema.Literal('cancel'), id: Schema.Int }),
])
export type HostFrame = typeof HostFrame.Type

export const ChildFrame = Schema.Union([
  Schema.Struct({ t: Schema.Literal('ready'), operations: Schema.Array(OperationMeta), contributions: Schema.Array(ContributionMeta) }),
  Schema.Struct({ t: Schema.Literal('setup-failed'), message: Schema.String }),
  Schema.Struct({ t: Schema.Literal('done'), id: Schema.Int, exit: RemoteExit }),
  Schema.Struct({ t: Schema.Literal('ask'), id: Schema.Int, run: Schema.Int, request: AskRequest }),
])
export type ChildFrame = typeof ChildFrame.Type

export const decodeHostFrame = Schema.decodeUnknownEffect(Schema.fromJsonString(HostFrame))
export const decodeChildFrame = Schema.decodeUnknownEffect(Schema.fromJsonString(ChildFrame))
export const encodeHostFrame = Schema.encodeSync(Schema.fromJsonString(HostFrame))
export const encodeChildFrame = Schema.encodeSync(Schema.fromJsonString(ChildFrame))

/** `threads.*` matches `threads.list`; anything else matches itself. */
export const matchesOperation = (pattern: string, operationId: string) =>
  pattern === '*' || (pattern.endsWith('.*') ? operationId.startsWith(pattern.slice(0, -1)) : pattern === operationId)

const verdict = Schema.Union([
  Schema.TaggedStruct('Allow', {}),
  Schema.TaggedStruct('Defer', {}),
  Schema.TaggedStruct('Ask', { reason: Schema.String, change: Schema.optionalKey(ProposedChange) }),
  Schema.TaggedStruct('Deny', { reason: Schema.String }),
])
export const decodeVerdict = Schema.decodeUnknownEffect(verdict)

/** A bug or an unsupported request inside the bridge itself (a frame for the wrong phase, a streaming call). */
export class BridgeFault extends Schema.TaggedError<BridgeFault>()('BridgeFault', {
  reason: Schema.String,
  hint: Schema.String.pipe(
    Schema.withConstructorDefault(
      Effect.succeed('Ask the person to grant the plugin "trusted" to run it in-process, or report the bridge bug with this reason.'),
    ),
  ),
}) {
  override get message() {
    return this.reason
  }
}
