import { defineOperation } from '@notrecode/kernel/operation'
import { Schema } from 'effect'

/**
 * The terminal channel: a running `notre tui` pairs itself over its own authenticated connection, and the calls that
 * follow reach the terminal's own actions — the ones `apps/tui/src/app/actions.ts` declares for the palette, the keys
 * and now an agent alike. `@notrecode/webmcp` does the same for a web page. Schema-only, so the terminal, the CLI and an
 * agent read it without loading the plugin.
 */

const Identifier = Schema.String.check(Schema.isPattern(/^[a-f0-9-]{36}$/u))

/**
 * The pairing id shown in the terminal's status line, or the eight characters it shows; never a title, a pid, a tty or a
 * port. A prefix resolves only while exactly one live lease carries it, so two terminals cannot answer for each other.
 */
const PairingId = Schema.String.check(Schema.isPattern(/^[a-f0-9-]{8,36}$/u)).annotate({
  description: 'The pairing id in the terminal’s status line, or its first 8 characters. Pair the terminal first.',
})

/** One action a paired terminal listed, as it declared itself. */
export const TuiActionTool = Schema.Struct({
  name: Schema.String,
  title: Schema.String,
  description: Schema.String,
  readOnly: Schema.Boolean,
  consequential: Schema.Boolean,
  inputSchema: Schema.optionalKey(Schema.Json),
})
export type TuiActionTool = typeof TuiActionTool.Type

/** The terminal a call went through: its participant and the lease it answered on. */
const TuiTarget = Schema.Struct({ pairing: Schema.String, participant: Schema.String })

/** Why the terminal channel could not reach a terminal or one of its actions; `hint` says what to change. */
export class TuiUnavailable extends Schema.TaggedError<TuiUnavailable>()('TuiUnavailable', {
  message: Schema.String,
  hint: Schema.String,
}) {}

const Dispatch = Schema.Union([
  Schema.TaggedStruct('List', {}),
  Schema.TaggedStruct('Call', { action: Schema.String, input: Schema.Json }),
  Schema.TaggedStruct('Check', {}),
])
export type TuiDispatch = typeof Dispatch.Type

const Answer = Schema.Union([
  Schema.TaggedStruct('Listed', { tools: Schema.Array(TuiActionTool).check(Schema.isMaxLength(64)) }),
  Schema.TaggedStruct('Called', { text: Schema.String, structuredContent: Schema.optionalKey(Schema.Json) }),
  Schema.TaggedStruct('Checked', {}),
  Schema.TaggedStruct('Refused', { message: Schema.String }),
])
export type TuiAnswer = typeof Answer.Type

/**
 * The private control plane of one `notre tui`: it opens a lease on the connection that runs it, claims one request at a
 * time of the ones `tui.offers` pushes, and answers it. Only that exact connection may do any of it, and the lease
 * ends with the connection, a revocation, the expiry or a new plugin generation. Never contributed to the tool or CLI
 * catalog: pairing is how a terminal becomes reachable, not a command a person runs.
 */
export const tuiPairOp = defineOperation({
  id: 'tui.pair',
  kind: 'mutation',
  exposure: ['admin'],
  description:
    'Manages a short-lived pairing with a running terminal on the authenticated connection. Only that exact connection can open, claim, finish or revoke its pairing, and only a person’s own terminal pairs. Runs only when the person pairs a terminal.',
  input: Schema.Union([
    Schema.TaggedStruct('Open', {}),
    Schema.TaggedStruct('Close', { pairing: PairingId }),
    Schema.TaggedStruct('Claim', { pairing: PairingId, ticket: Identifier }),
    Schema.TaggedStruct('Finish', { pairing: PairingId, ticket: Identifier, answer: Answer }),
  ]),
  output: Schema.Union([
    Schema.TaggedStruct('Opened', { pairing: PairingId, expiresAt: Schema.Number, participant: Schema.String }),
    Schema.TaggedStruct('Claimed', { dispatch: Dispatch }),
    Schema.TaggedStruct('Done', {}),
  ]),
  error: TuiUnavailable,
})

/**
 * The requests waiting for one paired terminal, pushed as they arrive: the terminal claims each ticket with `tui.pair`, so
 * an idle terminal sends nothing. It ends when the lease is revoked or expires, and fails once the lease is gone.
 */
export const tuiOffersOp = defineOperation({
  id: 'tui.offers',
  kind: 'subscription',
  exposure: ['admin'],
  description:
    'Follows the requests waiting for one terminal pairing on the authenticated connection that opened it: each element is a ticket the terminal claims with `tui.pair`. Only that exact connection can follow it. Read-only.',
  input: Schema.Struct({ pairing: PairingId }),
  output: Schema.Struct({ ticket: Identifier }),
  error: TuiUnavailable,
})

export const tuiToolsOp = defineOperation({
  id: 'tui.tools',
  kind: 'query',
  exposure: ['admin'],
  description:
    'The actions a running terminal offers a paired agent: open a screen, select a thread, read the visible frame, type into the composer, run a palette row. Requires the exact id shown in the paired terminal’s status line, on a session with the same principal and grant. Read-only.',
  input: Schema.Struct({ pairing: PairingId }),
  output: Schema.Struct({ terminal: TuiTarget, tools: Schema.Array(TuiActionTool).check(Schema.isMaxLength(64)) }),
  error: TuiUnavailable,
})

export const tuiCallOp = defineOperation({
  id: 'tui.call',
  kind: 'mutation',
  exposure: ['admin'],
  description:
    'Runs one action of a paired terminal — a screen, a thread row’s commands (`tui.thread.select`, `tui.thread.rename`, `tui.thread.archive`, `tui.thread.restore`), the composer, a palette row or the panes (`tui.tools` lists them all with their input Schema). It runs exactly as the person’s own key would, and a decision — approve, reject, the send, stopping the turn, quitting — is refused: a person answers those. Runs only when the person asked.',
  input: Schema.Struct({
    pairing: PairingId,
    action: Schema.String.check(Schema.isNonEmpty(), Schema.isMaxLength(128)).annotate({ description: 'The action name, as `tui.tools` lists it.' }),
    input: Schema.optionalKey(Schema.Record(Schema.String, Schema.Json).annotate({ description: 'The action input as a JSON object; `{}` when omitted.' })),
  }),
  output: Schema.Struct({
    terminal: TuiTarget,
    action: Schema.String,
    text: Schema.String,
    structuredContent: Schema.optionalKey(Schema.Json),
  }),
  error: TuiUnavailable,
})

/** `plugins.builtin.tui-mcp.config`: the switch a person flips to keep this installation's terminals unpaired. */
export const TuiMcpOptions = Schema.Struct({
  pairing: Schema.optionalKey(
    Schema.Boolean.annotate({
      description: 'Let a running `notre tui` pair itself, so an agent can inspect and drive its screens, threads, composer and palette actions. Default true.',
      default: true,
    }),
  ),
})
export type TuiMcpOptions = typeof TuiMcpOptions.Type

export type TuiPairOp = typeof tuiPairOp
export type TuiOffersOp = typeof tuiOffersOp
export type TuiToolsOp = typeof tuiToolsOp
export type TuiCallOp = typeof tuiCallOp

export const operations = [tuiPairOp, tuiOffersOp, tuiToolsOp, tuiCallOp] as const
