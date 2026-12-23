import { type AccountView, accountsList } from '@notrecode/ai-accounts/contracts'
import { allowPeerOperations, identitiesEnsure, ResourceIds } from '@notrecode/federation/contracts'
import { KeyIdentities } from '@notrecode/federation/identity'
import { loadInstallationIdentity } from '@notrecode/federation/installation-identity'
import { contribute, contributeEach, Verdict } from '@notrecode/kernel/contribution'
import { type InvokeError, type WireError } from '@notrecode/kernel/errors'
import { CurrentInvocation, withInvocation } from '@notrecode/kernel/invocation'
import { isLoaded, Kernel } from '@notrecode/kernel/kernel-service'
import { type OperationDef } from '@notrecode/kernel/operation'
import { definePlugin } from '@notrecode/kernel/plugin'
import { whenLoaded } from '@notrecode/kernel/when-loaded'
import { exposeTools } from '@notrecode/runtime-contracts/exposure'
import { type ModelError, type ModelPart, type ModelRequest, modelsInvoke } from '@notrecode/models/contracts'
import { usageCorrectCopies, usageRecord, UsageStoreError } from '@notrecode/runtime-contracts/usage'
import { Clock, Effect, Layer, Match, Option, Ref, Schema, Stream } from 'effect'
import { SecureRandom, Signature } from 'effect/crypto'
import { SqlClient } from 'effect/sql'
import {
  type Capacity,
  type Lease,
  LeaseGrant,
  type LeaseLimits,
  type LedgerRow,
  type ModelResult,
  type Offer,
  type OfferInput,
  operations,
  peerOperations,
  type Pool,
  PoolRefused,
  type PoolsError,
  PoolsFailure,
  poolsCreate,
  poolsExecute,
  poolsInvite,
  poolsJoin,
  poolsLease,
  poolsLeases,
  poolsLeave,
  poolsLedger,
  poolsList,
  poolsOffer,
  poolsOffers,
  poolsRank,
  poolsReceipts,
  poolsRelease,
  poolsUse,
  poolsWithdraw,
  type Receipt,
  ReceiptBody,
  type Use,
  type UseOutput,
} from './contracts.ts'
import { CurrentLease, type LeaseUsage, withLease } from './lease-context.ts'
import { Peers } from './peer.ts'
import { defaultRates, PoolPolicy, type UnitRates } from './policy.ts'
import { makeStore } from './store.ts'
import { poolsPanel } from './ui-metadata.ts'

export interface PoolsOptions {
  /** How a use becomes normalized units. Default: 1 per token, 1000 per slot-second. */
  readonly rates?: Partial<UnitRates>
  /** Operations bounded by the lease slot (`CurrentLease`) when a call runs under one. Default `models.invoke`, `fleet.run`. */
  readonly boundedOperations?: ReadonlyArray<string>
  /** A new pool's longest lease when `pools.create` names none. Default one hour. */
  readonly maxLeaseMs?: number
  /** How long a `pools.invite` invitation and an offer's execute grant stay valid. Default 30 days. */
  readonly grantTtlMs?: number
}

const defaultBoundedOperations = ['models.invoke', 'fleet.run'] as const

const cryptoLayer = KeyIdentities.layer.pipe(Layer.provide(Signature.layerWebCrypto), Layer.provideMerge(SecureRandom.layerWebCrypto))

type AnyPoolsError = typeof PoolsError.Type

/** The `fleet.run` fields a leased command sets. */
interface FleetCommand {
  readonly command: string
  readonly timeoutMs?: number
}

/**
 * The fields of `fleet.run`'s answer the pool reads, pinned to fleet's own output by `test/fleet-contract.test.ts`: a
 * rename or a new field there breaks that file at typecheck. A copy rather than an import because `@notrecode/fleet`
 * would make pools depend on the plugin it schedules commands through, and the pool narrows what it bills for into its
 * own `CommandOutcome` anyway.
 */
export const FleetRunOutput = Schema.Struct({
  result: Schema.Struct({
    command: Schema.String,
    cwd: Schema.String,
    exitCode: Schema.NullOr(Schema.Number),
    status: Schema.String,
    stdout: Schema.String,
    stderr: Schema.String,
    durationMs: Schema.Number,
    ranOn: Schema.String,
  }),
})

const limitsOf = (wanted: { readonly units: number | undefined; readonly calls: number | undefined }): LeaseLimits => {
  const limits: { -readonly [Key in keyof LeaseLimits]: LeaseLimits[Key] } = {}
  if (wanted.units !== undefined) limits.units = Math.max(1, wanted.units)
  if (wanted.calls !== undefined) limits.calls = wanted.calls
  return limits
}

const leaseHints = {
  expired: 'Take a new lease with `notre pools lease <pool>` (pools.lease).',
  exhausted: 'Take a new lease with higher limits (`notre pools lease <pool> --limits.units N`), or release this one.',
  released: 'Take a new lease with `notre pools lease <pool>`.',
} as const

const leaseLine =
  'lease {id} on {offer} for {holder}: {state}, used {used.units}[[/{limits.units}]] units in {used.calls}[[/{limits.calls}]] calls, until {expiresAt|time}'

/** One declaration: agent tool, MCP tool, `notre pools …` command and web palette action for each. */
const exposures = exposeTools({
  name: 'pools',
  entries: [
    {
      _tag: 'Tool',
      operation: poolsCreate.id,
      cli: { positional: ['id'] },
      render: { _tag: 'Text', lines: ['pool {id} ({policy}) coordinated by {coordinator}', '[[resource: {resource}]]'] },
    },
    {
      _tag: 'Tool',
      operation: poolsJoin.id,
      cli: { positional: ['pool'] },
      render: { _tag: 'Text', lines: ['{member.member} joined {pool.id} ({pool.policy})'] },
    },
    {
      _tag: 'Tool',
      operation: poolsInvite.id,
      cli: { positional: ['pool', 'grantee'] },
      render: {
        _tag: 'Text',
        lines: [
          'invitation for {resource}:',
          '{invitation|json}',
          { status: 'On the peer: notre op run capabilities.accept <invitation>, then notre pools join {resource}' },
        ],
      },
    },
    {
      _tag: 'Tool',
      operation: poolsLeave.id,
      destructive: true,
      cli: { positional: ['pool'] },
      render: { _tag: 'Text', lines: ['left {pool}: {withdrawn} offers withdrawn, {released} leases released'] },
    },
    {
      _tag: 'Tool',
      operation: poolsList.id,
      render: {
        _tag: 'Table',
        columns: [
          { label: 'pool', value: '{pool.id}' },
          { label: 'policy', value: '{pool.policy}' },
          { label: 'members', value: '{members|count}' },
          { label: 'remote', value: '{remote|yes:yes}{remote|no:no}' },
          { label: 'resource', value: '{pool.resource|default:-}' },
        ],
        empty: 'no pools: create one with `notre pools create <id>`',
      },
    },
    {
      _tag: 'Tool',
      operation: poolsOffer.id,
      cli: { positional: ['pool'] },
      render: { _tag: 'Text', lines: ['offer {id} in {pool}: {capacity._tag} × {concurrency} at price {price}', { status: '[[warning: {warning}]]' }] },
    },
    {
      _tag: 'Tool',
      operation: poolsWithdraw.id,
      destructive: true,
      cli: { positional: ['pool', 'offer'] },
      render: { _tag: 'Text', lines: ['offer {id}: {state}'] },
    },
    {
      _tag: 'Tool',
      operation: poolsOffers.id,
      cli: { positional: ['pool'] },
      render: {
        _tag: 'Table',
        columns: [
          { label: 'offer', value: '{id}' },
          { label: 'owner', value: '{owner}' },
          { label: 'kind', value: '{capacity._tag}' },
          { label: 'what', value: '{capacity.model}{capacity.labels|join:,}' },
          { label: 'load', value: '{active}/{concurrency}' },
          { label: 'price', value: '{price}' },
          { label: 'state', value: '{state}' },
        ],
        empty: 'no offers yet: `notre pools offer <pool>` contributes capacity',
      },
    },
    { _tag: 'Tool', operation: poolsLease.id, cli: { positional: ['pool'] }, render: { _tag: 'Text', lines: [leaseLine] } },
    {
      _tag: 'Tool',
      operation: poolsLeases.id,
      cli: { positional: ['pool'] },
      render: {
        _tag: 'Table',
        columns: [
          { label: 'lease', value: '{id}' },
          { label: 'holder', value: '{holder}' },
          { label: 'offer', value: '{offer}' },
          { label: 'state', value: '{state}' },
          { label: 'units', value: '{used.units}[[/{limits.units}]]' },
          { label: 'calls', value: '{used.calls}[[/{limits.calls}]]' },
          { label: 'until', value: '{expiresAt|time}' },
        ],
        empty: 'no leases',
      },
    },
    { _tag: 'Tool', operation: poolsRelease.id, cli: { positional: ['pool', 'lease'] }, render: { _tag: 'Text', lines: [leaseLine] } },
    {
      _tag: 'Tool',
      operation: poolsUse.id,
      cli: { positional: ['pool', 'lease'] },
      render: {
        _tag: 'Text',
        lines: [
          '[[{output.result.text}]]',
          '[[{output.result.stdout|chomp}]]',
          {
            status:
              'receipt {receipt.id}: {receipt.units} units ({receipt.measuredBy}{receipt.measured|no:, estimated}) signed by {receipt.signer}{receipt.verified|no: UNVERIFIED}',
          },
          { status: '{lease.state}: used {lease.used.units}[[/{lease.limits.units}]] units' },
        ],
      },
    },
    {
      _tag: 'Tool',
      operation: poolsReceipts.id,
      cli: { positional: ['pool'] },
      render: {
        _tag: 'Table',
        columns: [
          { label: 'receipt', value: '{id}' },
          { label: 'giver', value: '{giver}' },
          { label: 'taker', value: '{taker}' },
          { label: 'units', value: '{units}' },
          { label: 'by', value: '{measuredBy}' },
          { label: 'verified', value: '{verified|yes:yes}{verified|no:NO}' },
          { label: 'at', value: '{at|time}' },
        ],
        empty: 'no receipts yet',
      },
    },
    {
      _tag: 'Tool',
      operation: poolsLedger.id,
      cli: { positional: ['pool'] },
      render: {
        _tag: 'Table',
        rows: 'rows',
        columns: [
          { label: 'member', value: '{member}' },
          { label: 'given', value: '{given}' },
          { label: 'taken', value: '{taken}' },
          { label: 'balance', value: '{balance}' },
          { label: 'allowance', value: '{allowance|default:-}' },
        ],
        empty: 'nothing given or taken yet',
        after: ['[[reciprocity: take ≤ {reciprocity.k} × given + {reciprocity.grace}]]'],
      },
    },
    { _tag: 'Internal', operation: poolsExecute.id, reason: "the coordinator → owner hop of pools.use; peers reach it through federation's allowlist" },
    { _tag: 'Internal', operation: poolsRank.id, reason: 'the scheduling policy seam pools.lease calls; plugins add policies as matched impls' },
  ],
})

interface Ran {
  readonly output: UseOutput
  readonly tokens: number
  readonly costMicros: number
  readonly measured: boolean
  readonly slotMillis: number
}

interface Folded {
  readonly text: string
  readonly toolCalls: ModelResult['toolCalls']
  readonly finish: Option.Option<{ readonly model: string; readonly usage: ModelResult['usage']; readonly costMicros: number; readonly measured: boolean }>
}

const foldPart = (state: Folded, part: ModelPart): Folded =>
  Match.valueTags(part, {
    TextDelta: (text): Folded => ({ ...state, text: state.text + text.delta }),
    ToolCall: (call): Folded => ({ ...state, toolCalls: [...state.toolCalls, { id: call.id, name: call.name, params: call.params }] }),
    Finish: (finish): Folded => ({
      ...state,
      finish: Option.some({ model: finish.model, usage: finish.usage, costMicros: finish.costMicros, measured: finish.measured }),
    }),
    ReasoningDelta: (): Folded => state,
  })

const emptyUsage = { inputTokens: 0, cachedTokens: 0, cacheWriteTokens: 0, outputTokens: 0, reasoningTokens: 0 }

/** Collects a model stream on the owner: only the answer and its measured usage leave this installation. */
const modelWork = Effect.fn('model work')(function* (request: ModelRequest): Effect.fn.Return<Ran, InvokeError | ModelError, Kernel> {
  const kernel = yield* Kernel
  const folded = yield* Stream.runFold(kernel.stream(modelsInvoke, request), (): Folded => ({ text: '', toolCalls: [], finish: Option.none() }), foldPart)

  const finish = Option.getOrElse(folded.finish, () => ({ model: request.model, usage: emptyUsage, costMicros: 0, measured: false }))
  return {
    output: {
      _tag: 'Model',
      result: { text: folded.text, toolCalls: folded.toolCalls, model: finish.model, usage: finish.usage, measured: finish.measured },
    },
    tokens: finish.usage.inputTokens + finish.usage.outputTokens,
    costMicros: finish.costMicros,
    measured: finish.measured,
    slotMillis: 0,
  }
})

/** Runs a command through the owner's fleet (`fleet.run`): its duration is the slot time the receipt charges. */
const commandWork = Effect.fn('command work')(function* (use: Extract<Use, { readonly _tag: 'Command' }>): Effect.fn.Return<Ran, WireError, Kernel> {
  const kernel = yield* Kernel
  const input: FleetCommand = use.timeoutMs === undefined ? { command: use.command } : { command: use.command, timeoutMs: use.timeoutMs }
  const raw = yield* kernel.invokeEncoded('fleet.run', input)
  const decoded = yield* Schema.decodeUnknownEffect(FleetRunOutput)(raw).pipe(Effect.orDie)

  const { exitCode, status, stdout, stderr } = decoded.result
  const durationMs = Math.max(0, Math.round(decoded.result.durationMs))
  return {
    output: { _tag: 'Command', result: { exitCode, status, stdout, stderr, durationMs } },
    tokens: 0,
    costMicros: 0,
    measured: true,
    slotMillis: durationMs,
  }
})

const modelOf = (use: Use) => (use._tag === 'Model' ? use.request.model : undefined)

/**
 * Compute and model capacity pools: members offer capacity, `pools.lease` picks an offer by the pool's policy and signs a
 * lease, `pools.use` runs the call on the offer owner's installation (a peer's through federation's `peers.call`) and
 * returns a receipt the owner signed with its installation key, and the ledger sums receipts into given and taken units.
 */
export const poolsPlugin = (options: PoolsOptions = {}) =>
  definePlugin({
    id: 'pools',
    version: '1.0.0',
    operations,
    setup: Effect.gen(function* () {
      const store = yield* makeStore
      const sql = yield* SqlClient.SqlClient
      // One crypto layer, built once for the three services it holds: a per-call provide rebuilt it three times and
      // stopped a host from swapping the backend (workerd, a test's Digest).
      const [identity, keys, random] = yield* Effect.all([loadInstallationIdentity, KeyIdentities, SecureRandom.SecureRandom]).pipe(Effect.provide(cryptoLayer))
      const self = identity.did
      const rates: UnitRates = { ...defaultRates, ...options.rates }
      const bounded = new Set(options.boundedOperations ?? defaultBoundedOperations)
      const defaultMaxLeaseMs = options.maxLeaseMs ?? 3_600_000
      const grantTtlMs = options.grantTtlMs ?? 30 * 24 * 3_600_000
      const now = Clock.currentTimeMillis
      const caller = Effect.map(Effect.service(CurrentInvocation), invocation => invocation.participant)
      const hasOperation = (id: string) => Effect.flatMap(Effect.service(Kernel), kernel => isLoaded(kernel, id))

      /** A refusal for an owner plugin that is loaded and cannot answer: `accounts.list` failing is not "no accounts". */
      const unreadable = (operation: string, error: { readonly _tag: string }, next: string) =>
        new PoolsFailure({
          message: `${operation} failed (${error._tag}), so this capacity could not be checked`,
          hint: `${next}, then retry; \`notre pools offer\` refuses rather than price capacity it cannot read.`,
        })

      /**
       * This installation's accounts through ai-accounts' own contract: `None` when that plugin is not loaded (a pool
       * still prices capacity without a quota reading), its views otherwise. Its failures are refusals, so a quota or
       * terms check that cannot read the accounts says so instead of passing.
       */
      const accountViews: Effect.Effect<Option.Option<ReadonlyArray<AccountView>>, AnyPoolsError, Kernel> = Effect.gen(function* () {
        const kernel = yield* Kernel
        return yield* Effect.matchEffect(kernel.invoke(accountsList, {}), {
          onFailure: error =>
            error._tag === 'ResolutionError' && error.kind === 'UnknownOperation'
              ? Effect.succeed(Option.none())
              : Effect.fail(unreadable('accounts.list', error, 'Run `notre accounts list` to see why')),
          onSuccess: views => Effect.succeed(Option.some(views)),
        })
      })

      /** The pool's agent identity through federation's own contract: `null` when it is not loaded, a refusal when it fails. */
      const poolAgent: Effect.Effect<string | null, AnyPoolsError, Kernel> = Effect.gen(function* () {
        const kernel = yield* Kernel
        return yield* Effect.matchEffect(kernel.invoke(identitiesEnsure, { name: 'pools' }), {
          onFailure: error =>
            error._tag === 'ResolutionError' && error.kind === 'UnknownOperation'
              ? Effect.succeed(null)
              : Effect.fail(unreadable('identities.ensure', error, 'Enable federation (`notre plugins enable federation`) or check its key store')),
          onSuccess: ensured => Effect.succeed(ensured.did),
        })
      })

      type Located =
        | { readonly _tag: 'Local'; readonly pool: Pool }
        | { readonly _tag: 'Remote'; readonly resource: string; readonly pool: Option.Option<Pool> }

      const locate = (ref: string) =>
        Effect.gen(function* () {
          const local = yield* store.pool(ref)
          if (local !== undefined) return { _tag: 'Local', pool: local } satisfies Located
          const remote = (yield* store.remotes).find(pool => pool.resource === ref)
          const owner = ResourceIds.parseAny(ref)
          if (owner === undefined || owner.kind !== 'pool' || owner.owner === self) return yield* Peers.notFound(ref)

          return { _tag: 'Remote', resource: ref, pool: Option.fromUndefinedOr(remote) } satisfies Located
        })

      const requireMember = (pool: Pool) =>
        Effect.gen(function* () {
          const participant = yield* caller
          const members = yield* store.members(pool.id)
          if (members.some(member => member.member === participant.id)) return participant
          return yield* Peers.refused(
            'not-member',
            `${participant.id} is not a member of pool ${pool.id}`,
            `Join it first with \`notre pools join ${pool.resource ?? pool.id}\` (a peer needs the pool's invitation, from \`notre pools invite\`).`,
          )
        })

      const expireDue = Effect.flatMap(now, store.expireDue)

      // Leases and receipts -----------------------------------------------------------------------------------------

      const verifyLease = (lease: Lease, poolResource: string | null) =>
        Effect.gen(function* () {
          const signer = poolResource === null ? self : ResourceIds.ownerOf(poolResource)
          const grant = Schema.encodeSync(LeaseGrant)(lease)
          const valid =
            signer !== undefined && lease.signature !== null && lease.resource === poolResource
              ? yield* keys.verify({ did: signer, payload: grant, signature: lease.signature })
              : false
          if (!valid)
            return yield* Peers.refused(
              'invalid',
              `lease ${lease.id} is not signed by the coordinator of ${poolResource ?? lease.pool}`,
              'Use a lease issued by `pools.lease` on the pool coordinator; a copied or edited lease is refused.',
            )
        })

      const signReceipt = (body: ReceiptBody) =>
        Effect.map(identity.sign(Schema.encodeSync(ReceiptBody)(body)), signature => ({ ...body, signature, verified: true }))

      const verifyReceipt = (receipt: Receipt) =>
        receipt.signature === null
          ? Effect.succeed(false)
          : keys.verify({ did: receipt.signer, payload: Schema.encodeSync(ReceiptBody)(receipt), signature: receipt.signature })

      // Model quota limits the owner set on an offer: read from ai-accounts' recorded readings, no CLI runs.
      const quotaBlock = (capacity: Capacity) =>
        Effect.gen(function* () {
          const limits = capacity._tag === 'Model' ? (capacity.quota ?? []) : []
          const account = capacity._tag === 'Model' ? capacity.account : undefined
          if (limits.length === 0 || account === undefined) return undefined
          const view = Option.getOrUndefined(yield* accountViews)?.find(entry => entry.account.id === account)

          const windows = view?.quota?.windows ?? []
          for (const limit of limits) {
            const relevant = windows.filter(window =>
              limit.window === '*' ? window.kind !== 'model' : window.id === limit.window || window.kind === limit.window,
            )
            const spent = relevant.find(window => window.usedPercent >= limit.maxPercent)
            if (spent !== undefined) return `${account}'s ${spent.label} window is at ${spent.usedPercent}% (the owner keeps it under ${limit.maxPercent}%)`
          }
          return undefined
        })

      /** Runs one use on this installation, the offer's owner, under the lease slot, and signs what it measured. */
      const runUse = (input: { readonly offer: Offer; readonly lease: Lease; readonly use: Use }) =>
        Effect.gen(function* () {
          const { offer, lease, use } = input
          if (offer.installation !== self)
            return yield* Peers.refused(
              'invalid',
              `offer ${offer.id} does not run on this installation`,
              'Send the use to the pool coordinator with pools.use.',
            )
          if (lease.offer !== offer.id)
            return yield* Peers.refused('invalid', `lease ${lease.id} holds another offer`, 'Use the lease pools.lease returned for this offer.')
          const at = yield* now
          const owned = yield* store.ownerUsage(lease.id)
          const used = { units: Math.max(lease.used.units, owned.units), calls: Math.max(lease.used.calls, owned.calls) }
          const block = PoolPolicy.leaseBlock({ ...lease, used }, at)
          if (block !== undefined) return yield* Peers.refused(block, `lease ${lease.id} is ${block}`, leaseHints[block])
          const model = modelOf(use)
          if (offer.capacity._tag === 'Model' && (use._tag !== 'Model' || model === undefined || !PoolPolicy.serves(offer.capacity, { _tag: 'Model', model })))
            return yield* Peers.refused(
              'invalid',
              `offer ${offer.id} serves ${offer.capacity.model}, not ${model ?? 'a command'}`,
              'Lease an offer for that model.',
            )
          if (offer.capacity._tag === 'Compute' && use._tag !== 'Command')
            return yield* Peers.refused('invalid', `offer ${offer.id} is compute capacity`, 'Lease a model offer for a model call (`--need.model`).')
          if (use._tag === 'Model' && lease.limits.units !== undefined) {
            const estimate = PoolPolicy.unitsOf({ rates, price: offer.price, tokens: PoolPolicy.estimateModelTokens(use.request), slotMillis: 0 })
            if (used.units + estimate > lease.limits.units)
              return yield* Peers.refused(
                'exhausted',
                `this call needs about ${estimate} units; lease ${lease.id} has ${lease.limits.units - used.units} left`,
                `${leaseHints.exhausted} Or lower the request's maxOutputTokens.`,
              )
          }
          const quota = yield* quotaBlock(offer.capacity)
          if (quota !== undefined)
            return yield* Peers.refused('quota', quota, 'Wait for the window to reset (accounts.quota shows when), or lease another offer.')

          yield* store.putLease(lease)
          const recorded = yield* Ref.make<ReadonlyArray<LeaseUsage>>([])
          const slot = { pool: lease.pool, lease: lease.id, holder: lease.holder, record: (usage: LeaseUsage) => Ref.update(recorded, all => [...all, usage]) }
          const work: Effect.Effect<Ran, InvokeError | WireError | ModelError, Kernel> =
            use._tag === 'Model'
              ? modelWork(
                  offer.capacity._tag === 'Model' && offer.capacity.account !== undefined ? { ...use.request, account: offer.capacity.account } : use.request,
                )
              : commandWork(use)
          const ran = yield* work.pipe(
            effect => withLease(slot)(effect),
            Effect.mapError(error =>
              error instanceof PoolRefused || error instanceof PoolsFailure
                ? error
                : new PoolsFailure({
                    message: `the leased call failed on ${self}: ${'message' in error && typeof error.message === 'string' ? error.message : error._tag}`,
                    hint:
                      use._tag === 'Model'
                        ? "Check the owner's model setup (`notre models list` there); the lease is not charged for a failed call."
                        : 'Check that the owner runs the fleet plugin (`notre fleet workers` there); the lease is not charged for a failed call.',
                  }),
            ),
          )
          const records = yield* Ref.get(recorded)
          const fromRecords = records.length > 0
          const tokens = fromRecords ? records.reduce((sum, entry) => sum + entry.tokens, 0) : ran.tokens
          const body: ReceiptBody = {
            id: yield* random.uuidV4(),
            pool: lease.pool,
            lease: lease.id,
            offer: offer.id,
            giver: offer.owner,
            taker: lease.holder,
            resource: offer.capacity._tag === 'Model' ? 'model' : 'compute',
            measuredBy: use._tag === 'Command' ? 'fleet.run' : fromRecords ? 'usage.record' : 'finish',
            measured: fromRecords ? records.every(entry => entry.measured) : ran.measured,
            tokens,
            costMicros: fromRecords ? records.reduce((sum, entry) => sum + entry.costMicros, 0) : ran.costMicros,
            slotMillis: ran.slotMillis,
            units: PoolPolicy.unitsOf({ rates, price: offer.price, tokens, slotMillis: ran.slotMillis }),
            at: yield* now,
            signer: self,
          }
          const receipt = yield* signReceipt(body)
          yield* store.addOwnerUsage(lease.id, receipt.units)

          return { output: ran.output, receipt }
        })

      // Coordinator side ---------------------------------------------------------------------------------------------

      const ledgerOf = (pool: Pool) =>
        Effect.gen(function* () {
          const totals = yield* store.totals(pool.id)
          const members = (yield* store.members(pool.id)).map(member => member.member)

          const names = [...new Set([...members, ...totals.given.map(row => row.member), ...totals.taken.map(row => row.member)])].sort()
          const rows = names.map((member): LedgerRow => {
            const given = totals.given.find(row => row.member === member)?.units ?? 0
            const taken = totals.taken.find(row => row.member === member)?.units ?? 0
            return {
              member,
              given,
              taken,
              balance: given - taken,
              allowance: pool.reciprocity === null ? null : PoolPolicy.allowanceOf(pool.reciprocity, { given, taken }),
            }
          })
          return { pool: pool.id, reciprocity: pool.reciprocity, rows }
        })

      const issueLease = (pool: Pool, input: (typeof poolsLease)['input']['Type']) =>
        Effect.gen(function* () {
          const holder = yield* requireMember(pool)
          const ledger = yield* ledgerOf(pool)
          const allowance = pool.reciprocity === null ? undefined : (ledger.rows.find(row => row.member === holder.id)?.allowance ?? 0)
          return yield* sql
            .withTransaction(
              Effect.gen(function* () {
                const at = yield* now
                yield* store.expireDue(at)
                const candidates = (yield* store.offers(pool.id)).filter(
                  offer => offer.state === 'open' && offer.active < offer.concurrency && PoolPolicy.serves(offer.capacity, input.need),
                )
                if (candidates.length === 0)
                  return yield* Peers.refused(
                    'no-capacity',
                    `no open offer in pool ${pool.id} serves ${input.need._tag === 'Model' ? input.need.model : `compute [${(input.need.labels ?? []).join(', ')}]`} with a free slot`,
                    `See what is offered with \`notre pools offers ${pool.id}\`; wait for a lease to end or ask a member to \`notre pools offer\`.`,
                  )
                const kernel = yield* Kernel
                const ranked = yield* kernel.invoke(poolsRank, {
                  policy: pool.policy,
                  holder: holder.id,
                  candidates: candidates.map(offer => ({ offer, load: offer.active / offer.concurrency })),
                  given: Object.fromEntries(ledger.rows.map(row => [row.member, row.given])),
                })
                const chosen = candidates.find(offer => offer.id === ranked[0]) ?? candidates[0]
                if (chosen === undefined)
                  return yield* Peers.refused(
                    'no-capacity',
                    `the ${pool.policy} policy picked no offer`,
                    'Check the policy with `notre ops explain pools.rank`.',
                  )
                const limitUnits = allowance === undefined ? input.limits?.units : Math.min(input.limits?.units ?? allowance, allowance)
                const ttl = Math.min(input.ttlMs ?? pool.maxLeaseMs, pool.maxLeaseMs)
                const grant = {
                  id: yield* random.uuidV4(),
                  pool: pool.id,
                  resource: pool.resource,
                  offer: chosen.id,
                  holder: holder.id,
                  issuedAt: at,
                  expiresAt: at + ttl,
                  limits: limitsOf({ units: limitUnits, calls: input.limits?.calls }),
                }
                const lease: Lease = {
                  ...grant,
                  used: { units: 0, calls: 0 },
                  state: 'active',
                  signature: yield* identity.sign(Schema.encodeSync(LeaseGrant)(grant)),
                }
                yield* store.putLease(lease)

                return lease
              }),
            )
            .pipe(
              Effect.catchTag('SqlError', cause =>
                Effect.fail(new PoolsFailure({ message: `could not issue the lease: ${cause.message}`, hint: 'Retry; check the database is writable.' })),
              ),
            )
        })

      /** The coordinator's own participant makes the hop to an owner: the owner granted it, not the lease holder. */
      const asAgent =
        (pool: Pool, correlationId: string) =>
        <A, E, R>(effect: Effect.Effect<A, E, R>) =>
          pool.agent === null
            ? effect
            : withInvocation({ participant: { id: pool.agent, kind: 'agent', installation: self }, scope: {}, correlationId })(effect)

      const useLease = (pool: Pool, input: (typeof poolsUse)['input']['Type']) =>
        Effect.gen(function* () {
          const participant = yield* caller
          yield* expireDue
          const lease = yield* store.lease(input.lease)
          if (lease === undefined || lease.pool !== pool.id)
            return yield* Peers.refused(
              'unknown-lease',
              `pool ${pool.id} has no lease ${input.lease}`,
              `List leases with \`notre pools leases ${pool.id}\`, or take one with pools.lease.`,
            )
          if (lease.holder !== participant.id)
            return yield* Peers.refused(
              'not-member',
              `lease ${lease.id} belongs to ${lease.holder}`,
              'Take your own lease with pools.lease; leases are not transferable.',
            )
          const block = PoolPolicy.leaseBlock(lease, yield* now)
          if (block !== undefined) return yield* Peers.refused(block, `lease ${lease.id} is ${block}`, leaseHints[block])
          const offer = yield* store.offer(lease.offer)
          if (offer === undefined) return yield* Peers.refused('unknown-lease', `offer ${lease.offer} is gone`, 'Take a new lease with pools.lease.')
          const ran =
            offer.installation === self
              ? yield* runUse({ offer, lease, use: input.use })
              : yield* asAgent(
                  pool,
                  lease.id,
                )(
                  Peers.call({
                    resource: offer.id,
                    operation: poolsExecute,
                    input: { pool: pool.resource ?? pool.id, offer: offer.id, lease, use: input.use },
                  }),
                )
          const receipt = ran.receipt
          const verified =
            (yield* verifyReceipt(receipt)) &&
            receipt.signer === offer.installation &&
            receipt.lease === lease.id &&
            receipt.giver === offer.owner &&
            receipt.taker === lease.holder &&
            receipt.offer === offer.id
          const stored = { ...receipt, pool: pool.id, verified }
          yield* store.putReceipt(stored)
          yield* store.addUse(lease.id, verified ? receipt.units : 0)
          const after = yield* store.lease(lease.id)
          const next = after ?? lease
          if (next.state === 'active' && PoolPolicy.leaseBlock(next, yield* now) === 'exhausted') yield* store.setLeaseState(lease.id, 'exhausted')

          return {
            output: ran.output,
            receipt: stored,
            lease: {
              ...next,
              state: next.state === 'active' && PoolPolicy.leaseBlock(next, yield* now) === 'exhausted' ? 'exhausted' : next.state,
            } satisfies Lease,
          }
        })

      const offerHere = (pool: Pool, input: (typeof poolsOffer)['input']['Type']) =>
        Effect.gen(function* () {
          const participant = yield* requireMember(pool)
          yield* checkTerms(input.offer)
          const at = yield* now
          if (input.delegate !== undefined) {
            const kernel = yield* Kernel
            yield* kernel.invokeEncoded('capabilities.accept', input.delegate.invitation).pipe(
              Effect.mapError(
                () =>
                  new PoolsFailure({
                    message: `could not accept the execute grant for ${input.delegate?.offer ?? 'the offer'}`,
                    hint: "Offer again from the member's installation; its invitation must name this pool's agent.",
                  }),
              ),
            )
          }
          const capacity = stripAccount(input.offer.capacity, input.delegate !== undefined)
          const offer: Offer = {
            id: input.delegate?.offer ?? (yield* random.uuidV4()),
            pool: pool.id,
            owner: participant.id,
            installation: input.delegate === undefined ? self : (participant.installation ?? self),
            capacity,
            concurrency: input.offer.concurrency ?? (capacity._tag === 'Compute' ? capacity.slots : 1),
            price: input.offer.price ?? 1,
            active: 0,
            state: 'open',
            warning: warningOf(capacity),
            offeredAt: at,
          }
          yield* store.putOffer(offer)

          return offer
        })

      const checkTerms = (offer: OfferInput) =>
        Effect.gen(function* () {
          if (offer.capacity._tag !== 'Model') return
          if (offer.capacity.billing === 'subscription' && offer.acceptTermsRisk !== true)
            return yield* Peers.refused(
              'terms',
              `pooling a subscription (${offer.capacity.provider}) may break the provider's terms of service`,
              'Read the provider terms; offer it again with `acceptTermsRisk: true` only if you accept that risk, or offer an API-key account (`billing: api`).',
            )
          if (offer.capacity.account === undefined || offer.capacity.billing === 'subscription') return
          const views = Option.getOrUndefined(yield* accountViews)
          const account = views?.find(view => view.account.id === (offer.capacity._tag === 'Model' ? offer.capacity.account : undefined))
          if (account !== undefined && account.account.kind !== 'api')
            return yield* Peers.refused(
              'terms',
              `account ${account.account.id} is a ${account.account.kind} subscription, not an API key`,
              'Offer it with `billing: subscription` and `acceptTermsRisk: true` if you accept the provider-terms risk.',
            )
        })

      // The account id stays with its owner: a coordinator elsewhere gets the capacity without it.
      const stripAccount = (capacity: Capacity, remote: boolean): Capacity => {
        if (!remote || capacity._tag !== 'Model' || capacity.account === undefined) return capacity
        const { account: _account, ...rest } = capacity
        return rest
      }

      const warningOf = (capacity: Capacity) =>
        capacity._tag === 'Model' && capacity.billing === 'subscription'
          ? `subscription capacity (${capacity.provider}): pooling it may break the provider's terms; the owner accepted that risk`
          : null

      const poolOf = (ref: string) =>
        Effect.flatMap(locate(ref), located => (located._tag === 'Local' ? Effect.succeed(located.pool) : Effect.fail(Peers.notFound(ref))))

      /** Runs `local` on the coordinator, or forwards the same operation and input to the remote coordinator. */
      const routed =
        <I extends { readonly pool: string }, O, E, K extends 'query' | 'mutation'>(
          operation: OperationDef<I, O, E, K>,
          local: (pool: Pool, input: I) => Effect.Effect<O, E | InvokeError, Kernel>,
        ) =>
        (input: I): Effect.Effect<O, E | InvokeError | AnyPoolsError, Kernel> =>
          Effect.flatMap(locate(input.pool), (located): Effect.Effect<O, E | InvokeError | AnyPoolsError, Kernel> =>
            located._tag === 'Local' ? local(located.pool, input) : Peers.call({ resource: located.resource, operation, input }),
          )

      // Contributions ------------------------------------------------------------------------------------------------

      const contributions = [
        contribute(poolsCreate).impl({
          name: 'store',
          run: input =>
            Effect.gen(function* () {
              const participant = yield* caller
              if ((yield* store.pool(input.id)) !== undefined)
                return yield* Peers.refused('invalid', `pool ${input.id} already exists`, `Pick another id, or see it with \`notre pools list\`.`)
              const agent = yield* poolAgent
              const at = yield* now
              const pool: Pool = {
                id: input.id,
                resource: ResourceIds.of({ owner: self, kind: 'pool', id: input.id }),
                name: input.name ?? input.id,
                coordinator: self,
                owner: participant.id,
                agent,
                policy: input.policy ?? 'cheapest',
                reciprocity: input.reciprocity ?? null,
                maxLeaseMs: input.maxLeaseMs ?? defaultMaxLeaseMs,
                createdAt: at,
              }
              yield* store.putPool(pool)
              yield* store.putMember({ pool: pool.id, member: participant.id, installation: participant.installation ?? null, joinedAt: at })

              return pool
            }),
        }),
        contribute(poolsJoin).impl({
          name: 'store',
          run: input =>
            Effect.gen(function* () {
              const located = yield* locate(input.pool)
              if (located._tag === 'Remote') {
                const joined = yield* Peers.call({ resource: located.resource, operation: poolsJoin, input })
                yield* store.putRemote(joined.pool, yield* now)
                return joined
              }
              const participant = yield* caller
              const member = { pool: located.pool.id, member: participant.id, installation: participant.installation ?? null, joinedAt: yield* now }
              yield* store.putMember(member)

              return { pool: located.pool, member }
            }),
        }),
        contribute(poolsInvite).impl({
          name: 'federation',
          run: input =>
            Effect.gen(function* () {
              const pool = yield* poolOf(input.pool)
              const participant = yield* caller
              if (participant.id !== pool.owner)
                return yield* Peers.refused('not-owner', `only ${pool.owner} invites into pool ${pool.id}`, 'Ask the pool owner to run `notre pools invite`.')
              if (pool.resource === null || !(yield* hasOperation('capabilities.grant')))
                return yield* new PoolsFailure({
                  message: 'inviting a peer needs federation',
                  hint: 'Enable federation (`notre plugins enable federation`) and retry.',
                })
              const kernel = yield* Kernel
              const invitation = yield* kernel
                .invokeEncoded('capabilities.grant', {
                  resource: pool.resource,
                  grantee: input.grantee,
                  operations: [...peerOperations],
                  ttlMs: input.ttlMs ?? grantTtlMs,
                })
                .pipe(
                  Effect.mapError(
                    error =>
                      new PoolsFailure({ message: `could not sign the invitation: ${error._tag}`, hint: 'Check `notre federation id` works, then retry.' }),
                  ),
                )

              return { resource: pool.resource, invitation: Schema.decodeUnknownSync(Schema.Json)(invitation) }
            }),
        }),
        contribute(poolsLeave).impl({
          name: 'store',
          run: input =>
            Effect.gen(function* () {
              const located = yield* locate(input.pool)
              if (located._tag === 'Remote') {
                const left = yield* Peers.call({ resource: located.resource, operation: poolsLeave, input })
                yield* store.removeRemote(located.resource)
                return left
              }
              const pool = located.pool
              const participant = yield* requireMember(pool)
              const offers = (yield* store.offers(pool.id)).filter(offer => offer.owner === participant.id && offer.state === 'open')
              yield* Effect.forEach(offers, offer => store.withdraw(offer.id), { discard: true })
              const leases = (yield* store.leases(pool.id)).filter(lease => lease.holder === participant.id && lease.state === 'active')
              yield* Effect.forEach(leases, lease => store.setLeaseState(lease.id, 'released'), { discard: true })
              yield* store.leave(pool.id, participant.id, yield* now)

              return { pool: pool.id, withdrawn: offers.length, released: leases.length }
            }),
        }),
        contribute(poolsList).impl({
          name: 'store',
          run: () =>
            Effect.gen(function* () {
              const local = yield* store.pools
              const rows = yield* Effect.forEach(local, pool => Effect.map(store.members(pool.id), members => ({ pool, members, remote: false })))
              const remote = (yield* store.remotes).map(pool => ({ pool, members: [], remote: true }))

              return [...rows, ...remote]
            }),
        }),
        contribute(poolsOffer).impl({
          name: 'store',
          run: input =>
            Effect.gen(function* () {
              const located = yield* locate(input.pool)
              if (located._tag === 'Local') return yield* offerHere(located.pool, input)
              // A member's offer to a remote pool: the capacity stays here; the coordinator gets a grant to run it.
              const pool = Option.getOrUndefined(located.pool)
              if (pool === undefined || pool.agent === null)
                return yield* Peers.refused(
                  'not-member',
                  `join ${located.resource} before offering to it`,
                  `Run \`notre pools join ${located.resource}\` first.`,
                )
              yield* checkTerms(input.offer)
              const participant = yield* caller
              const offerId = ResourceIds.of({ owner: self, kind: 'pool-offer', id: yield* random.uuidV4() })
              const kernel = yield* Kernel
              const invitation = yield* kernel
                .invokeEncoded('capabilities.grant', { resource: offerId, grantee: pool.agent, operations: [poolsExecute.id], ttlMs: grantTtlMs })
                .pipe(
                  Effect.mapError(
                    error =>
                      new PoolsFailure({
                        message: `could not grant the coordinator the offer: ${error._tag}`,
                        hint: 'Check federation is enabled here, then retry.',
                      }),
                  ),
                )
              const offered = yield* Peers.call({
                resource: located.resource,
                operation: poolsOffer,
                input: {
                  pool: located.resource,
                  offer: input.offer,
                  delegate: { offer: offerId, invitation: Schema.decodeUnknownSync(Schema.Json)(invitation) },
                },
              })
              // The owner's own copy keeps the account, which never leaves this installation.
              yield* store.putOffer({ ...offered, pool: located.resource, owner: participant.id, installation: self, capacity: input.offer.capacity })

              return offered
            }),
        }),
        contribute(poolsWithdraw).impl({
          name: 'store',
          run: routed(poolsWithdraw, (pool, input: (typeof poolsWithdraw)['input']['Type']) =>
            Effect.gen(function* () {
              const participant = yield* requireMember(pool)
              const offer = yield* store.offer(input.offer)
              if (offer === undefined || offer.pool !== pool.id)
                return yield* Peers.refused('invalid', `pool ${pool.id} has no offer ${input.offer}`, `List offers with \`notre pools offers ${pool.id}\`.`)
              if (offer.owner !== participant.id && pool.owner !== participant.id)
                return yield* Peers.refused(
                  'not-owner',
                  `offer ${offer.id} belongs to ${offer.owner}`,
                  'Only the member who offered it or the pool owner withdraws it.',
                )
              yield* store.withdraw(offer.id)

              return { ...offer, state: 'withdrawn' as const }
            }),
          ),
        }),
        contribute(poolsOffers).impl({
          name: 'store',
          run: routed(poolsOffers, (pool, _input: (typeof poolsOffers)['input']['Type']) =>
            Effect.gen(function* () {
              yield* requireMember(pool)
              yield* expireDue
              return yield* store.offers(pool.id)
            }),
          ),
        }),
        contribute(poolsLease).impl({ name: 'store', run: routed(poolsLease, issueLease) }),
        contribute(poolsLeases).impl({
          name: 'store',
          run: routed(poolsLeases, (pool, input: (typeof poolsLeases)['input']['Type']) =>
            Effect.gen(function* () {
              yield* requireMember(pool)
              yield* expireDue
              const leases = yield* store.leases(pool.id)

              return input.holder === undefined ? leases : leases.filter(lease => lease.holder === input.holder)
            }),
          ),
        }),
        contribute(poolsRelease).impl({
          name: 'store',
          run: routed(poolsRelease, (pool, input: (typeof poolsRelease)['input']['Type']) =>
            Effect.gen(function* () {
              const participant = yield* requireMember(pool)
              const lease = yield* store.lease(input.lease)
              if (lease === undefined || lease.pool !== pool.id)
                return yield* Peers.refused(
                  'unknown-lease',
                  `pool ${pool.id} has no lease ${input.lease}`,
                  `List leases with \`notre pools leases ${pool.id}\`.`,
                )
              if (lease.holder !== participant.id && pool.owner !== participant.id)
                return yield* Peers.refused('not-owner', `lease ${lease.id} belongs to ${lease.holder}`, 'Only its holder or the pool owner releases it.')
              if (lease.state === 'active') yield* store.setLeaseState(lease.id, 'released')

              return { ...lease, state: lease.state === 'active' ? ('released' as const) : lease.state }
            }),
          ),
        }),
        contribute(poolsUse).impl({ name: 'store', run: routed(poolsUse, useLease) }),
        contribute(poolsExecute).impl({
          name: 'owner',
          run: input =>
            Effect.gen(function* () {
              const offer = yield* store.offer(input.offer)
              if (offer === undefined)
                return yield* Peers.refused(
                  'invalid',
                  `no offer ${input.offer} here`,
                  'The owner withdrew or never made this offer; take a lease on another one.',
                )
              const poolResource = input.pool.startsWith('notre://') ? input.pool : ((yield* store.pool(input.pool))?.resource ?? null)
              yield* verifyLease(input.lease, poolResource)
              return yield* runUse({ offer, lease: input.lease, use: input.use })
            }),
        }),
        contribute(poolsReceipts).impl({
          name: 'store',
          run: routed(poolsReceipts, (pool, input: (typeof poolsReceipts)['input']['Type']) =>
            Effect.gen(function* () {
              yield* requireMember(pool)
              return yield* store.receipts({ pool: pool.id, lease: input.lease, limit: input.limit ?? 50 })
            }),
          ),
        }),
        contribute(poolsLedger).impl({
          name: 'store',
          run: routed(poolsLedger, (pool, _input: (typeof poolsLedger)['input']['Type']) => Effect.flatMap(requireMember(pool), () => ledgerOf(pool))),
        }),
        contribute(poolsRank).impl({
          name: 'cheapest',
          match: { keys: ['cheapest'] },
          run: input => Effect.succeed(PoolPolicy.rankCheapest(input.candidates)),
        }),
        contribute(poolsRank).impl({
          name: 'least-loaded',
          match: { keys: ['least-loaded'] },
          run: input => Effect.succeed(PoolPolicy.rankLeastLoaded(input.candidates)),
        }),
        contribute(poolsRank).impl({
          name: 'owner-first',
          match: { keys: ['owner-first'] },
          run: input => Effect.succeed(PoolPolicy.rankOwnerFirst(input.holder, input.candidates)),
        }),
        contribute(poolsRank).impl({
          name: 'fair-share',
          match: { keys: ['fair-share'] },
          run: input => Effect.succeed(PoolPolicy.rankFairShare(input.candidates, input.given)),
        }),
        // Reciprocity is a replaceable admit guard (`pools/reciprocity`): a member takes at most k × given + grace units.
        contribute(poolsLease).admit({
          name: 'reciprocity',
          guard: input =>
            Effect.gen(function* () {
              const pool = yield* store.pool(input.pool)
              if (pool === undefined || pool.reciprocity === null) return Verdict.allow
              const participant = yield* caller
              const row = (yield* ledgerOf(pool)).rows.find(entry => entry.member === participant.id)

              const allowance = row?.allowance ?? PoolPolicy.allowanceOf(pool.reciprocity, { given: 0, taken: 0 })
              const wanted = Math.max(1, input.estimate ?? input.limits?.units ?? 1)
              if (wanted <= allowance) return Verdict.allow
              return Verdict.deny(
                `reciprocity: ${participant.id} gave ${row?.given ?? 0} and took ${row?.taken ?? 0} units in pool ${pool.id}; ` +
                  `the pool admits ${pool.reciprocity.k} × given + ${pool.reciprocity.grace} (${allowance} left, ${wanted} wanted). ` +
                  `Offer capacity with \`notre pools offer ${pool.id}\` and let others use it, then lease again.`,
              )
            }).pipe(Effect.orElseSucceed(() => Verdict.deny('reciprocity: the ledger could not be read; retry once the database is writable'))),
        }),
        // R10: a call made under a lease (any bounded operation) is refused once the lease ended or ran out.
        contributeEach({
          select: operation => bounded.has(operation.id),
          build: () => ({
            phase: 'admit',
            name: 'lease',
            guard: () =>
              Effect.gen(function* () {
                const slot = yield* CurrentLease
                if (slot === undefined) return Verdict.allow
                const lease = yield* store.lease(slot.lease)
                if (lease === undefined) return Verdict.deny(`lease ${slot.lease} is unknown here; take one with pools.lease`)
                const owned = yield* store.ownerUsage(lease.id)
                const block = PoolPolicy.leaseBlock(
                  { ...lease, used: { units: Math.max(lease.used.units, owned.units), calls: Math.max(lease.used.calls, owned.calls) } },
                  yield* now,
                )

                return block === undefined ? Verdict.allow : Verdict.deny(`lease ${lease.id} is ${block}: ${leaseHints[block]}`)
              }).pipe(Effect.orElseSucceed(() => Verdict.deny('lease: its state could not be read; retry once the database is writable'))),
          }),
        }),
        // Measured, not guessed: each usage a call under a lease records is attributed to the lease's receipt.
        whenLoaded(
          contribute(usageRecord).finalize({
            name: 'lease',
            map: entry =>
              Effect.flatMap(Effect.service(CurrentLease), slot =>
                slot === undefined || entry.repeated === true
                  ? Effect.succeed(entry)
                  : Effect.as(slot.record({ tokens: entry.inputTokens + entry.outputTokens, costMicros: entry.costMicros, measured: entry.measured }), entry),
              ),
          }),
        ),
        // A lease's own count names no call, so a call made while one ran cannot be corrected in both.
        whenLoaded(
          contribute(usageCorrectCopies).finalize({
            name: 'lease',
            map: call =>
              store.leasedAt(call.at).pipe(
                Effect.mapError(({ message, hint }) => new UsageStoreError({ reason: message, hint })),
                Effect.filterOrFail(
                  leased => !leased,
                  () =>
                    new UsageStoreError({
                      reason: 'a pool lease ran at its time and may have counted it',
                      hint: 'It stays as it is: the receipts of a lease are signed and never change.',
                    }),
                ),
                Effect.as(call),
              ),
          }),
        ),
        // Its panel: selected by id, not through `@notrecode/docklayout/contracts`, so a kernel without the layout plugin
        // keeps this entry and pools never depends on the layout package.
        contributeEach({
          select: operation => operation.id === 'ui.contributions',
          build: () => ({
            phase: 'finalize',
            name: 'ui-pools',
            map: (entries: ReadonlyArray<unknown>, input: { readonly slot?: string | undefined }) =>
              Effect.succeed(input.slot === undefined ? [...entries, poolsPanel] : entries),
          }),
        }),
        // Peers may call the pool operations on the coordinator and pools.execute on an offer's owner (federation's allowlist).
        whenLoaded(
          allowPeerOperations({
            name: 'pools',
            entries: [
              ...peerOperations.map(operation => ({ operation, resourceKind: 'pool', resourceField: 'pool' })),
              { operation: poolsExecute.id, resourceKind: 'pool-offer', resourceField: 'offer' },
            ],
          }),
        ),
        whenLoaded(exposures),
      ]
      return contributions
    }),
  })
