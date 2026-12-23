import { Caller, CliSettings, defineCliCommand, failure, Output, padToWidth, render } from '@notrecode/cli-plugin'
import { presentation } from '@notrecode/cli-plugin/presentation'
import { Effect, Schema } from 'effect'
import {
  type ProvisionReceipt,
  accountsProvisionApprove,
  accountsProvisionList,
  accountsProvisionPlan,
  accountsProvisionRevoke,
  accountsProvisionSend,
} from '../provision-contracts.ts'

/**
 * `notre accounts provision`: the five steps a person takes to put one of this installation's accounts on another machine it
 * enrolled, and to see or withdraw what was planned. The commands are thin on purpose — the decision, the credential
 * policy, the digest, the owner check and the agent refusal all live in `accounts.provision.*`, so the same refusal reads
 * the same from the CLI, the web UI and another machine. What this module owns is the person's words: a plan spelled as
 * `--to <machine> --as <ALIAS> [--transfer sealed|relay]`, the table the receipts print as, and the two hints that name
 * the command a person runs when a refusal told an agent to hand over.
 */

/** A receipt's destination in a person's words: a secret reference, or the target CLI's own sign-in. */
const lands = (receipt: ProvisionReceipt) =>
  receipt.destination.kind === 'secret-store' ? `secret:${receipt.destination.alias}` : 'the target CLI’s own sign-in'

const minutes = (receipt: ProvisionReceipt) => `${Math.max(1, Math.round((receipt.expiresAt - receipt.createdAt) / 60_000))} min`

/** How long a plan has left, from its own two stamps: the same answer twice, whatever the clock says when it is read. */
const lifetime = (receipt: ProvisionReceipt) => `in ${minutes(receipt)}`

/** The one line a person copies to approve exactly what they just read. */
const approveLine = (receipt: { readonly receipt: string; readonly digest: string }) =>
  `notre accounts provision approve ${receipt.receipt} --digest ${receipt.digest}`

/** What a plan answers: the receipt, what it moves, where it lands, and the approval it waits for. */
const planBlock = (receipt: ProvisionReceipt) => [
  `planned ${receipt.receipt} (${receipt.state})`,
  ...presentation.keyValues([
    { key: 'account', value: `${receipt.account} (${receipt.provider} ${receipt.credentialKind})` },
    { key: 'transfer', value: receipt.transfer === 'copy' ? `copy → ${lands(receipt)}` : 'relay → the target signs in itself' },
    { key: 'target', value: `${receipt.targetLabel} (${receipt.target.deviceId})` },
    { key: 'expires', value: lifetime(receipt) },
    { key: 'digest', value: receipt.digest },
    { key: 'policy', value: receipt.note },
  ]),
  `approve it with \`${approveLine(receipt)}\`; nothing has left this machine until you do, and \`notre accounts provision revoke ${receipt.receipt} --confirm\` withdraws it.`,
]

const stateLine = (receipt: ProvisionReceipt) => {
  if (receipt.state === 'revoked') return `revoked ${receipt.receipt}${receipt.revokedReason === null ? '' : `: ${receipt.revokedReason}`}`
  if (receipt.state === 'received') return `received ${receipt.receipt}: it is in ${lands(receipt)} on ${receipt.targetLabel}`
  return `${receipt.state} ${receipt.receipt}`
}

/** The next step after a state change, in the one command that takes it. */
const nextAfter = (receipt: ProvisionReceipt) => {
  if (receipt.state === 'approved') return `send it with \`notre accounts provision send ${receipt.receipt}\`.`
  if (receipt.state === 'sent') return 'the machine it was sealed for opens it; read the arrival with `notre accounts provision list`.'
  return undefined
}

const receiptsHeadings = ['RECEIPT', 'STATE', 'ACCOUNT', 'TRANSFER', 'LANDS', 'TARGET', 'EXPIRES'] as const

/**
 * Every receipt as one row: the id a person copies, what it moves, where it lands, what state it reached. No cell is
 * ever cut — a cut receipt is not the id to copy — so when the columns do not fit the width the receipt is stacked as
 * `label  value` lines instead, and every value stays whole.
 */
const receiptsTable = (receipts: ReadonlyArray<ProvisionReceipt>, width: number) => {
  const rows = receipts.map(receipt => [
    receipt.receipt,
    receipt.state,
    receipt.account,
    receipt.transfer,
    lands(receipt),
    receipt.targetLabel,
    lifetime(receipt),
  ])
  const widths = receiptsHeadings.map((heading, column) =>
    Math.max(presentation.cellWidth(heading), ...rows.map(row => presentation.cellWidth(row[column] ?? ''))),
  )
  const fitted = widths.reduce((total, each) => total + each, 0) + 2 * (receiptsHeadings.length - 1)
  if (fitted > width)
    return rows.flatMap((row, index) => [
      ...(index === 0 ? [] : ['']),
      ...presentation.keyValues(receiptsHeadings.map((key, column) => ({ key, value: row[column] }))),
    ])
  const pad = (cell: string, column: number) => padToWidth(cell, widths[column] ?? 0, 'left')
  return [[...receiptsHeadings], ...rows].map(cells => cells.map(pad).join('  ').trimEnd())
}

/** The width a table may use: the terminal's, or 80 when nothing measured one (a pipe, a CI job, `--json`). */
const tableWidth = Effect.gen(function* () {
  const settings = yield* CliSettings

  const measured = settings.width ?? 0
  return measured > 0 ? measured : 80
})

const plan = Effect.fn('ai-accounts plan')(function* (options: {
  readonly account: string
  readonly to: string
  readonly as: string | undefined
  readonly transfer: 'sealed' | 'relay'
  readonly ttl: number | undefined
}) {
  const caller = yield* Caller
  const out = yield* Output
  if (options.transfer === 'relay' && options.as !== undefined)
    return yield* failure(
      `a relayed sign-in lands nowhere, so --as ${options.as} has no secret store to name`,
      'Drop `--as` (`notre accounts provision plan <account> --to <machine> --transfer relay`): the machine runs its provider’s CLI and signs in there itself.',
    )
  if (options.transfer === 'sealed' && options.as === undefined)
    return yield* failure(
      'a copied key lands in the target secret store, so it needs the alias it lands under',
      'Name it (`notre accounts provision plan <account> --to <machine> --as MISTRAL_API_KEY`): the target reads `secret:MISTRAL_API_KEY` from then on.',
    )
  const target = { kind: 'device' as const, deviceId: options.to }
  // An omitted `--ttl` is not the same as a value: the plan then takes the contract's own default.
  const planned =
    options.transfer === 'relay'
      ? { account: options.account, transfer: 'relay' as const, target, destination: { kind: 'cli-login' as const } }
      : { account: options.account, transfer: 'copy' as const, target, destination: { kind: 'secret-store' as const, alias: options.as ?? '' } }
  const receipt = yield* caller.invoke(accountsProvisionPlan, options.ttl === undefined ? planned : { ...planned, ttlSeconds: options.ttl })
  yield* render(
    receipt,
    planBlock(receipt).reduce((printing, line) => Effect.andThen(printing, out.line(line)), Effect.void),
  )
})

/**
 * The owner's one approval. The operation refuses an agent and a caller who is not the owner; the CLI adds the one thing
 * a refusal cannot know — which command the person reading it should run instead.
 */
const approve = Effect.fn('ai-accounts approve')(function* (options: { readonly receipt: string; readonly digest: string }) {
  const caller = yield* Caller
  const out = yield* Output
  const approved = yield* caller
    .invokeTyped(accountsProvisionApprove, { ...options, confirm: true as const })
    .pipe(
      Effect.catchTag('ProvisionFailure', error =>
        Effect.fail(
          error.reason === 'agent-refused'
            ? failure(error.message, `${error.hint} The command is the person’s to run: \`${approveLine(options)}\`.`)
            : failure(error.message, error.hint),
        ),
      ),
    )
  const next = nextAfter(approved)
  yield* render(
    approved,
    Effect.gen(function* () {
      yield* out.line(`approved ${approved.receipt} (digest ${approved.digest})`)
      if (next !== undefined) yield* out.line(next)
    }),
  )
})

const send = Effect.fn('ai-accounts send')(function* (options: { readonly receipt: string }) {
  const caller = yield* Caller
  const out = yield* Output
  const sent = yield* caller
    .invokeTyped(accountsProvisionSend, options)
    .pipe(
      Effect.catchTag('ProvisionFailure', error =>
        Effect.fail(
          error.reason === 'agent-refused'
            ? failure(error.message, `${error.hint} The command is the person’s to run: \`notre accounts provision send ${options.receipt}\`.`)
            : failure(error.message, error.hint),
        ),
      ),
    )
  yield* render(
    sent,
    Effect.gen(function* () {
      yield* out.line(stateLine(sent))
      const next = nextAfter(sent)
      if (next !== undefined) yield* out.line(next)
    }),
  )
})

const list = Effect.fn('ai-accounts list')(function* (options: { readonly state: ProvisionReceipt['state'] | undefined; readonly limit: number | undefined }) {
  const caller = yield* Caller
  const out = yield* Output
  // Every filter is named or absent: an absent one is the contract's own default, never an empty value that narrows.
  const read =
    options.state === undefined
      ? options.limit === undefined
        ? {}
        : { limit: options.limit }
      : options.limit === undefined
        ? { state: options.state }
        : { state: options.state, limit: options.limit }
  const listed = yield* caller.invoke(accountsProvisionList, read)
  yield* render(
    listed,
    listed.receipts.length === 0
      ? Effect.gen(function* () {
          for (const line of presentation.emptyState({
            subject: 'no provisioning receipts',
            scope: 'on this installation',
            next: {
              command: 'notre accounts provision plan <account> --to <machine> --as <ALIAS>',
              why: 'you read the plan and its digest before anything leaves this machine',
            },
          }))
            yield* out.line(line)
        })
      : Effect.gen(function* () {
          const width = yield* tableWidth
          for (const line of receiptsTable(listed.receipts, width)) yield* out.line(line)
        }),
  )
})

const revoke = (options: { readonly receipt: string; readonly confirm: boolean; readonly reason: string | undefined }) =>
  options.confirm
    ? Effect.gen(function* () {
        const caller = yield* Caller
        const out = yield* Output
        // `confirm: true` as a literal: the operation's input refuses `false`, so an approval is never withdrawn by a default.
        const asked =
          options.reason === undefined
            ? { receipt: options.receipt, confirm: true as const }
            : { receipt: options.receipt, confirm: true as const, reason: options.reason }
        const revoked = yield* caller
          .invokeTyped(accountsProvisionRevoke, asked)
          .pipe(
            Effect.catchTag('ProvisionFailure', error =>
              Effect.fail(
                error.reason === 'agent-refused'
                  ? failure(
                      error.message,
                      `${error.hint} The command is the person’s to run: \`notre accounts provision revoke ${options.receipt} --confirm\`.`,
                    )
                  : failure(error.message, error.hint),
              ),
            ),
          )
        yield* render(revoked, out.line(stateLine(revoked)))
      })
    : Effect.fail(
        failure(
          `revoking ${options.receipt} withdraws an approval a person gave`,
          `Run \`notre accounts provision revoke ${options.receipt} --confirm\`; the receipt keeps its record and its reason.`,
        ),
      )

const receiptArg = Schema.String.annotate({ description: 'Receipt id (`notre accounts provision list` prints it).' })

export const planCommand = defineCliCommand({
  args: Schema.Struct({ account: Schema.String.annotate({ description: 'Account id on this machine (`notre accounts list`).' }) }),
  flags: Schema.Struct({
    to: Schema.String.annotate({ description: 'The enrolled machine it goes to, as `notre devices list` prints its id.' }),
    as: Schema.optionalKey(Schema.String.annotate({ description: 'The secret store alias it lands under on that machine (`MISTRAL_API_KEY`).' })),
    transfer: Schema.optionalKey(
      Schema.Literals(['sealed', 'relay']).annotate({
        description: '`sealed` copies the key into the target secret store; `relay` has the target sign in with its own CLI. Default sealed.',
      }),
    ),
    ttl: Schema.optionalKey(
      Schema.Int.check(Schema.isBetween({ minimum: 60, maximum: 3_600 })).annotate({ description: 'Seconds the plan waits to be approved. Default 900.' }),
    ),
  }),
  run: ({ args, flags }) => plan({ account: args.account, to: flags.to, as: flags.as, transfer: flags.transfer ?? 'sealed', ttl: flags.ttl }),
})

export const approveCommand = defineCliCommand({
  args: Schema.Struct({ receipt: receiptArg }),
  flags: Schema.Struct({
    digest: Schema.String.annotate({ description: 'The digest the plan answered: an approval names it, so what you read is what is sent.' }),
  }),
  run: ({ args, flags }) => approve({ receipt: args.receipt, digest: flags.digest }),
})

export const sendCommand = defineCliCommand({
  args: Schema.Struct({ receipt: receiptArg }),
  flags: Schema.Struct({}),
  run: ({ args }) => send({ receipt: args.receipt }),
})

export const listCommand = defineCliCommand({
  args: Schema.Struct({}),
  flags: Schema.Struct({
    state: Schema.optionalKey(
      Schema.Literals(['proposed', 'approved', 'sent', 'received', 'revoked', 'expired']).annotate({ description: 'Only receipts in this state.' }),
    ),
    limit: Schema.optionalKey(
      Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 200 })).annotate({ description: 'At most this many, newest first. Default 50.' }),
    ),
  }),
  run: ({ flags }) => list({ state: flags.state, limit: flags.limit }),
})

export const revokeCommand = defineCliCommand({
  args: Schema.Struct({ receipt: receiptArg }),
  flags: Schema.Struct({
    confirm: Schema.optionalKey(Schema.Boolean.annotate({ description: 'Required: an approval a person gave is withdrawn.' })),
    reason: Schema.optionalKey(Schema.String.check(Schema.isMaxLength(200)).annotate({ description: 'Why, kept on the receipt.' })),
  }),
  run: ({ args, flags }) => revoke({ receipt: args.receipt, confirm: flags.confirm === true, reason: flags.reason }),
})
