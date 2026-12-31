import { defineOperation } from '@notrecode/kernel/operation'
import { Schema } from 'effect'
import { InviteScope } from './invite.ts'

/**
 * `assist.deliver` is the one operation the helper's installation exposes to the host of an invite, and nothing else.
 * `assist.list` answers the helper's own agents.
 *
 * A helper who starts a session for a machine with nothing installed mints a peer pairing on their own installation
 * (`devices.pair { peer: true, expose: ['assist.deliver'] }`) and prints a one-liner. The host runs that line, joins the
 * peer pairing, mints its own scoped pairing link and calls this operation with it: the helper then pairs with the
 * host's link like any `notre join`, compares the match code and is a device of the host for the session.
 *
 * Who may call it: only a paired device of the helper's installation (the host, through the peer link). The guard refuses
 * every other caller, a local agent included, so an invite is never delivered by someone the helper did not hand it to.
 */

/** One tool the host grants the helper, as the MCP bridge serves it: the operation id and its own JSON Schema. */
export const AssistTool = Schema.Struct({
  operation: Schema.NonEmptyString,
  title: Schema.optionalKey(Schema.String),
  description: Schema.String,
  /** JSON Schema 2020-12 of the operation's encoded input, the same document `notre ops describe <id>` prints. */
  inputSchema: Schema.Json,
  readOnly: Schema.Boolean,
  destructive: Schema.Boolean,
})
export type AssistTool = typeof AssistTool.Type

/** The host's delivery: its pairing link (single use, scoped, expiring), the scope it narrowed to, and what the helper may call. */
export const AssistDelivery = Schema.Struct({
  /** The invite this delivery answers: an invite is single use. */
  invite: Schema.NonEmptyString,
  /** The host's `devices.pair { confirm: true }` link; the helper pairs with it and shows its match code. */
  link: Schema.NonEmptyString,
  /** The scope the host granted: the invite's request or a narrower one. */
  scope: InviteScope,
  /** How long the host admitted the helper. */
  minutes: Schema.Int.check(Schema.isGreaterThan(0)),
  /** Exactly what the bridge may list, so it never offers an operation the host did not grant. */
  tools: Schema.Array(AssistTool),
})
export type AssistDelivery = typeof AssistDelivery.Type

export class AssistDeliverRefused extends Schema.TaggedError<AssistDeliverRefused>()('AssistDeliverRefused', {
  message: Schema.String,
  hint: Schema.String,
}) {}

export const assistDeliver = defineOperation({
  id: 'assist.deliver',
  kind: 'mutation',
  description:
    "Hands the host's pairing link to the running `notre assist` of an invite: the helper then joins that link, shows its match code and keeps the session's credentials until the host stops. Only the paired host an invite minted may call it, and an invite delivers once. Runs only when the person asked: the host's consent screen is what starts the session.",
  input: AssistDelivery,
  output: Schema.Struct({ accepted: Schema.Boolean }),
  error: AssistDeliverRefused,
})

export class AssistListFailed extends Schema.TaggedError<AssistListFailed>()('AssistListFailed', {
  message: Schema.String,
  hint: Schema.String,
}) {}

/** An open help session, by its own fields: its credentials and the granted tools' schemas stay in its file. */
export const AssistSessionRow = Schema.Struct({
  sessionId: Schema.String,
  /** The installation being helped. */
  installation: Schema.String,
  name: Schema.String,
  scope: InviteScope,
  minutes: Schema.Int,
  startedAt: Schema.Number,
  /** When the helped side ends it; null when it never does by itself. */
  expiresAt: Schema.NullOr(Schema.Number),
  /** How many tools the helped side granted. */
  tools: Schema.Int,
})
export type AssistSessionRow = typeof AssistSessionRow.Type

export const assistList = defineOperation({
  id: 'assist.list',
  kind: 'query',
  exposure: ['admin'],
  description:
    'The open help sessions in which this installation helps another machine: whose, the scope and number of tools granted, when each started and ends. Never their credentials. Changes nothing, also not the file of an ended session.',
  input: Schema.Struct({}),
  output: Schema.Array(AssistSessionRow),
  error: AssistListFailed,
})

export const operations = [assistDeliver, assistList] as const
