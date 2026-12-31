import { Participants } from '@notrecode/kernel/invocation'
import { contribute } from '@notrecode/kernel/contribution'
import { Kernel } from '@notrecode/kernel/kernel-service'
import { defineOperation } from '@notrecode/kernel/operation'
import { Clock, Effect, Option, Schema } from 'effect'
import { type Account, AuthStatus, accountsList, accountsQuota, accountsStatus, localHost, Quota, type QuotaWindow } from './contracts.ts'

/**
 * A holder answers two narrow readings about one account of its own, for a coordinator that holds the grant its owner
 * issued here: `peers.accounts.holderStatus` and `peers.accounts.holderQuota`. The resource names the holder and the one
 * account (`notre://<the holder key>/account-holder/<account id>`), so a grant covers exactly that account and exactly one
 * verb — a status grant never lets a quota read through.
 *
 * Nothing is forwarded. The reading is produced inside the holder's own installation from the account row it already
 * stores: `accounts.status` or `accounts.quota`, the same typed operations a person runs there. The answer is a projected
 * `AuthStatus` or `Quota`, field by field — never the key, never a `secret:` reference, never a profile path, and never a
 * reference to a row this installation does not hold. A coordinator that only holds a `fleet.enroll` worker row gets an
 * actionable unavailable row here instead, because a holder with no account for that id is unconfigured rather than a
 * lookup somewhere else.
 */

/** The resource kind and input field one grant covers, as `peers.operations` names them. */
const holderKind = 'account-holder'
const holderField = 'holder'
const holderStatusOperationId = 'peers.accounts.holderStatus'
const holderQuotaOperationId = 'peers.accounts.holderQuota'

/** `notre://<owner key>/account-holder/<account id>`: the owner is the holder's did and the id its own `AccountId`. */
const holderPattern = /^notre:\/\/(z[1-9A-HJ-NP-Za-km-z]+)\/account-holder\/([a-z0-9][a-z0-9_-]{0,62})$/u
const prefix = 'did:key:'

/** The account a holder resource names, and the installation whose key it carries. */
export interface HolderResource {
  readonly owner: string
  readonly account: string
}

const parseHolderResource = (resource: string): HolderResource | undefined => {
  const [, key, account] = holderPattern.exec(resource) ?? []
  if (key === undefined || account === undefined) return undefined
  return { owner: `${prefix}${key}`, account }
}

/** The id a holder prints for one of its accounts; only that holder's installation answers for it. */
export const holderResourceOf = (input: HolderResource): string => `notre://${input.owner.slice(prefix.length)}/${holderKind}/${input.account}`

/** What a peer's request may be refused with here: a resource that is not this holder's, or a store that cannot answer. */
class HolderReadRefused extends Schema.TaggedError<HolderReadRefused>()('HolderReadRefused', {
  message: Schema.String,
  hint: Schema.String,
}) {}

/**
 * The one input a reading takes. The resource is checked here rather than by the contract, so a coordinator that names
 * something else is told what a holder resource looks like instead of getting a decode error.
 */
const HolderAsk = Schema.Struct({
  /** `holderField`: the input field a capability covers, as `holderPeerAccess` declares it. */
  holder: Schema.NonEmptyString.annotate({
    description: `The holder-owned resource id (\`notre://<the holder key>/${holderKind}/<account id>\`) the other installation's grant covers.`,
  }),
})

const holderTarget = (resource: string) => ({ holder: resource })

type HolderVerb = 'status' | 'quota'

/**
 * A sentence an upstream reading may carry a local path or a `secret:` reference in (a quota reason names the CLI line
 * to run by hand, a status detail names the reference it resolved). Neither ever leaves the holder: the fixed sentence
 * says what happened without them.
 */
const absolutePath = /(?:^|[\s("'=])\/[^\s)"']+/u
const reference = /secret:[A-Za-z_][A-Za-z0-9_]*/u
const leaks = (text: string) => absolutePath.test(text) || reference.test(text)

const unsaid = (text: string, fixed: string) => (leaks(text) ? fixed : text)

const statusDetail = (detail: string) =>
  unsaid(detail, 'the holder checked this account itself; the detail it reported names a local path or a credential reference and is not sent.')
const quotaReason = (account: string, reason: string) =>
  unsaid(reason, `the holder could not read this account's buckets; run \`notre accounts quota ${account}\` there for the reason.`)

const unreadable = (account: string, verb: HolderVerb) =>
  `the holder could not read this account; run \`notre accounts ${verb} ${account}\` there for the reason.`

/** Every field of a reading, enumerated: what a coordinator reads back and nothing else. */
const projectWindow = (window: QuotaWindow): QuotaWindow => {
  const projected: QuotaWindow = {
    id: window.id,
    label: window.label,
    kind: window.kind,
    usedPercent: window.usedPercent,
    resetsAt: window.resetsAt,
    windowMinutes: window.windowMinutes,
  }
  if (window.used === undefined) return projected
  if (window.limit === undefined) return { ...projected, used: window.used }
  if (window.currency === undefined) return { ...projected, used: window.used, limit: window.limit }
  return { ...projected, used: window.used, limit: window.limit, currency: window.currency }
}

const projectStatus = (status: AuthStatus): AuthStatus => ({
  account: status.account,
  // A peer on an older release decodes three states only; an unconfirmed key is `unknown` to it, the detail says why.
  state: status.state === 'unverified' ? 'unknown' : status.state,
  method: status.method,
  detail: statusDetail(status.detail),
  checkedAt: status.checkedAt,
})

const projectQuota = (quota: Quota): Quota => ({
  account: quota.account,
  state: quota.state,
  windows: quota.windows.map(projectWindow),
  extraUsage:
    quota.extraUsage === null
      ? null
      : {
          enabled: quota.extraUsage.enabled,
          usedPercent: quota.extraUsage.usedPercent,
          used: quota.extraUsage.used,
          monthlyLimit: quota.extraUsage.monthlyLimit,
          currency: quota.extraUsage.currency,
        },
  exhausted: quota.exhausted,
  exhaustedUntil: quota.exhaustedUntil,
  remainingPercent: quota.remainingPercent,
  reason: quota.reason === null ? null : quotaReason(quota.account, quota.reason),
  checkedAt: quota.checkedAt,
})

/** A reading this installation answers itself, without running anything: it names the next step on the holder. */
const answeredStatus = (account: string, detail: string, checkedAt: number): AuthStatus => ({
  account,
  state: 'unknown',
  method: null,
  detail,
  checkedAt,
})

const answeredQuota = (account: string, reason: string, checkedAt: number): Quota => ({
  account,
  state: 'unknown',
  windows: [],
  extraUsage: null,
  exhausted: false,
  exhaustedUntil: null,
  remainingPercent: null,
  reason,
  checkedAt,
})

const unconfigured = (account: string) =>
  `no account ${account} exists on this machine, so there is nothing to read here: add it there (\`notre accounts add --id ${account} --kind api --provider mistral --secret secret:ALIAS\`), then retry.`

const elsewhere = (account: Account) =>
  `this account's profile lives on ${account.host}, not here, so this installation reads no bucket for it and asks no other machine: read it where it lives (\`notre accounts quota ${account.id}\` on ${account.host}), or move it here.`

const disabled = (account: string) => `this account is disabled here: enable it on this machine (\`notre accounts enable ${account}\`), then retry.`

const refusal = (message: string, hint: string) => new HolderReadRefused({ message, hint })

const Words = Schema.Struct({
  message: Schema.optionalKey(Schema.String),
  reason: Schema.optionalKey(Schema.String),
  hint: Schema.optionalKey(Schema.String),
})
const wrapped = Schema.Struct({ error: Schema.optionalKey(Schema.Unknown) })
const decodeInstallationInfo = Schema.decodeUnknownOption(Schema.Struct({ did: Schema.String }))

const said = (value: string | undefined) => (value === undefined || value.length === 0 ? undefined : value)

/**
 * What a failure says, in the words its own error already offers: a peer call or a kernel boundary may carry the typed
 * error one level down (`error`), so both levels are read before the fixed sentence.
 */
const wordsOf = (error: unknown) => {
  const outer = Option.getOrUndefined(Schema.decodeUnknownOption(Words)(error))
  const innerRaw = Option.getOrUndefined(Schema.decodeUnknownOption(wrapped)(error))?.error
  const inner = innerRaw === undefined ? undefined : Option.getOrUndefined(Schema.decodeUnknownOption(Words)(innerRaw))
  return {
    message: said(inner?.reason) ?? said(inner?.message) ?? said(outer?.reason) ?? said(outer?.message) ?? 'this machine could not read its own account store.',
    hint: said(inner?.hint) ?? said(outer?.hint) ?? 'Run `notre doctor` on this machine, then retry the read.',
  }
}

const localDid = Effect.gen(function* () {
  const kernel = yield* Kernel
  const answered = yield* Effect.option(kernel.invokeEncoded('federation.installation.info', {}))

  if (Option.isNone(answered)) return Option.none<string>()
  return Option.map(decodeInstallationInfo(answered.value), decoded => decoded.did)
})

/**
 * The one account the request names, after the checks that decide whether this installation may read anything at all: the
 * resource is a holder resource of its own, and the account is its own, enabled and local. Everything else is answered
 * with a row naming the fix, so a coordinator sees why instead of a bare failure.
 */
type Selection = { readonly _tag: 'Ready'; readonly account: Account } | { readonly _tag: 'Answered'; readonly status: AuthStatus; readonly quota: Quota }

const select: (resource: string) => Effect.Effect<Selection, HolderReadRefused, Kernel> = Effect.fn('accounts holder select')(function* (resource: string) {
  const parsed = parseHolderResource(resource)
  if (parsed === undefined)
    return yield* Effect.fail(
      refusal(
        `${resource} is not a holder resource id.`,
        `Read \`notre://<the holder's key>/${holderKind}/<account id>\`, as the holder's \`notre shares list\` prints it.`,
      ),
    )
  const self = yield* localDid
  if (Option.isNone(self))
    return yield* Effect.fail(
      refusal(
        'this installation cannot name its own key, so it cannot answer as an account holder.',
        'Enable federation on the machine holding the account (`notre plugins enable federation`), then retry.',
      ),
    )
  if (parsed.owner !== self.value)
    return yield* Effect.fail(
      refusal(
        `${resource} names another installation's account.`,
        'Ask the installation the resource id names: only the holder of the account answers for it, and it never forwards the read.',
      ),
    )
  const kernel = yield* Kernel
  const now = yield* Clock.currentTimeMillis
  const accounts = yield* kernel.invoke(accountsList, {}).pipe(
    Effect.mapError(error => {
      const words = wordsOf(error)
      return refusal(words.message, words.hint)
    }),
  )

  const found = accounts.find(view => view.account.id === parsed.account)
  const answer = (detail: string) => ({
    _tag: 'Answered' as const,
    status: answeredStatus(parsed.account, detail, now),
    quota: answeredQuota(parsed.account, detail, now),
  })
  if (found === undefined) return answer(unconfigured(parsed.account))
  if (found.account.host !== localHost) return answer(elsewhere(found.account))
  if (!found.account.enabled) return answer(disabled(parsed.account))
  return { _tag: 'Ready' as const, account: found.account }
})

const readStatus = Effect.fn('accounts holder status')(function* (resource: string) {
  const selection = yield* select(resource)
  if (selection._tag === 'Answered') return selection.status
  const kernel = yield* Kernel
  const account = selection.account.id
  return yield* kernel.invoke(accountsStatus, { account }).pipe(
    Effect.map(projectStatus),
    // A reading this installation could not produce is `unknown` with what to run there, never a failure a peer has to
    // decode and never a sign-out it did not observe.
    Effect.catch(() => Effect.map(Clock.currentTimeMillis, now => answeredStatus(account, unreadable(account, 'status'), now))),
  )
})

const readQuota = Effect.fn('accounts holder quota')(function* (resource: string) {
  const selection = yield* select(resource)
  if (selection._tag === 'Answered') return selection.quota
  const kernel = yield* Kernel
  const account = selection.account.id
  return yield* kernel.invoke(accountsQuota, { account }).pipe(
    Effect.map(projectQuota),
    Effect.catch(() => Effect.map(Clock.currentTimeMillis, now => answeredQuota(account, unreadable(account, 'quota'), now))),
  )
})

const holderStatus = defineOperation({
  id: holderStatusOperationId,
  kind: 'query',
  description:
    "The auth status of one account of this installation, for the coordinator its owner granted `peers.accounts.holderStatus` on that account's `account-holder` resource. Internal: it answers another installation, projected field by field, and never sends a key, a `secret:` reference or a profile path.",
  input: HolderAsk,
  output: AuthStatus,
  error: HolderReadRefused,
})

const holderQuota = defineOperation({
  id: holderQuotaOperationId,
  kind: 'query',
  description:
    "This installation's own quota reading for one of its accounts (both Mistral billing buckets for an API-key account), for the coordinator its owner granted `peers.accounts.holderQuota` on that account's `account-holder` resource. Internal: it answers another installation, projected field by field, and never sends a key, a `secret:` reference or a profile path.",
  input: HolderAsk,
  output: Quota,
  error: HolderReadRefused,
})

/** The two peer-facing operations a machine registers to answer its coordinator. */
export const holderPeerOperations = [holderStatus, holderQuota] as const

/** What a machine adds to its `peers.operations` allowlist: one entry per verb, on the one resource kind. */
export const holderPeerAccess: ReadonlyArray<{ readonly operation: string; readonly resourceKind: string; readonly resourceField: string }> = [
  { operation: holderStatusOperationId, resourceKind: holderKind, resourceField: holderField },
  { operation: holderQuotaOperationId, resourceKind: holderKind, resourceField: holderField },
]

/** The two impls, for the plugin that registers `holderPeerOperations`. */
export const holderPeerContributions = [
  contribute(holderStatus).impl({ name: 'holder', strength: 'default', run: input => readStatus(input.holder) }),
  contribute(holderQuota).impl({ name: 'holder', strength: 'default', run: input => readQuota(input.holder) }),
] as const

/** What a coordinator's read can fail with: the peer channel's own refusal, or an answer this version cannot read. */
export class HolderReadFailed extends Schema.TaggedError<HolderReadFailed>()('HolderReadFailed', {
  resource: Schema.String,
  message: Schema.String,
  hint: Schema.String,
}) {}

const failed = (resource: string, error: unknown): HolderReadFailed => {
  const words = wordsOf(error)
  return new HolderReadFailed({ resource, message: words.message, hint: words.hint })
}

const decode = <A, I>(schema: Schema.Codec<A, I>, resource: string, answer: unknown): Effect.Effect<A, HolderReadFailed> =>
  Schema.decodeUnknownEffect(schema)(answer).pipe(
    Effect.mapError(
      () =>
        new HolderReadFailed({
          resource,
          message: 'the holder answered a reading this version cannot read.',
          hint: 'Update NOTREcode on this installation and on the holder, then read again.',
        }),
    ),
  )

/**
 * The coordinator's side of the two readings: the resource it already accepted, and the verb it holds a grant for. It
 * takes no url — `peers.call` resolves the holder from the owner-signed host record the invitation carried — and it never
 * touches a credential here: there is none to send, and the answer is the holder's projection.
 */
export const readHolder = {
  status: (resource: string): Effect.Effect<AuthStatus, HolderReadFailed, Kernel> =>
    Effect.gen(function* () {
      const kernel = yield* Kernel
      const answer = yield* Participants.asPartOf('ai-accounts')(
        kernel.invokeEncoded('peers.call', { resource, operation: holderStatusOperationId, input: holderTarget(resource) }),
      ).pipe(Effect.mapError(error => failed(resource, error)))
      return yield* decode(AuthStatus, resource, answer)
    }),
  quota: (resource: string): Effect.Effect<Quota, HolderReadFailed, Kernel> =>
    Effect.gen(function* () {
      const kernel = yield* Kernel
      const answer = yield* Participants.asPartOf('ai-accounts')(
        kernel.invokeEncoded('peers.call', { resource, operation: holderQuotaOperationId, input: holderTarget(resource) }),
      ).pipe(Effect.mapError(error => failed(resource, error)))
      return yield* decode(Quota, resource, answer)
    }),
} as const
