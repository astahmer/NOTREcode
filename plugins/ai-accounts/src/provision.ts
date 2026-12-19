import { CallerGrant, CallerOwner, CurrentInvocation } from '@notrecode/kernel/invocation'
import { Kernel } from '@notrecode/kernel/kernel-service'
import type { Secrets } from '@notrecode/runtime-contracts/secrets'
import { type Context, Effect, Option, Redacted, Schema } from 'effect'
import { Digest, SecureRandom } from 'effect/crypto'
import type { Store } from './store.ts'
import { localHost } from './contracts.ts'
import {
  type ProvisionDelivery,
  ProvisionFailure,
  type ProvisionEnvelopeHeader,
  type ProvisionPlanInput,
  type ProvisionReceipt,
  type ProvisionState,
  type SealedProvision,
  defaultProvisionTtlSeconds,
  maxProvisionTtlSeconds,
  minProvisionTtlSeconds,
} from './provision-contracts.ts'
import { provisionStep } from './provision-machine.ts'
import { credentialOf, type ProvisionPolicy, provisionRule } from './provision-policy.ts'
import { openProvision, type ProvisionCrypto, readProvisionHeader, sealProvision } from './provision-seal.ts'
import type { ProvisionStore } from './provision-store.ts'
import type { ProvisionTransportShape } from './provision-transport.ts'

/**
 * Provisioning behaviour: plan a credential's move to another enrolled machine, take the owner's one approval, seal it to
 * that machine's key and send it, and record what happened so it can be seen and revoked. The credential is read through
 * the runtime's `Secrets` at the moment it is sealed, so it exists as a plain string only inside the sealing call: it is
 * never logged, never part of a receipt and never in a span. The receiving machine opens the envelope with its own key and
 * writes the value to its own secret store, so what crosses is ciphertext and what remains on both machines is a
 * `secret:ALIAS` reference.
 */

/** A machine `devices.list` reports, decoded once at the boundary. */
export interface ProvisionDevice {
  readonly id: string
  readonly name: string
  readonly confirmedAt: number | null
  readonly expiresAt: number | null
  readonly revokedAt: number | null
}

const DeviceRow = Schema.Struct({
  id: Schema.String,
  name: Schema.String,
  confirmedAt: Schema.NullOr(Schema.Number),
  expiresAt: Schema.NullOr(Schema.Number),
  revokedAt: Schema.NullOr(Schema.Number),
})
const DeviceList = Schema.decodeUnknownOption(Schema.Struct({ devices: Schema.Array(DeviceRow) }))

const ResolvedError = Schema.decodeUnknownOption(Schema.Struct({ _tag: Schema.String, kind: Schema.optionalKey(Schema.String) }))

/** A kernel call by id answers errors as `unknown`; its tag is read here, never cast to a domain type. */
const isUnknownOperation = (error: unknown): boolean => {
  const decoded = ResolvedError(error)
  return Option.isSome(decoded) && decoded.value._tag === 'ResolutionError' && decoded.value.kind === 'UnknownOperation'
}

const Me = Schema.decodeUnknownOption(Schema.Struct({ installationOwner: Schema.Boolean }))

/** What `drop.keys.get` answers: the participant the key belongs to, and its public key (or none yet). */
const KeysGet = Schema.decodeUnknownOption(Schema.Struct({ participant: Schema.String, key: Schema.NullOr(Schema.String) }))

/** What `secrets.set` answers, decoded at the boundary: a reference, never a value. */
const SecretsSet = Schema.decodeUnknownOption(Schema.Struct({ alias: Schema.String, reference: Schema.String, store: Schema.String, location: Schema.String }))

/** A refusal this plugin's own operations answer, carried back through a transport as it was built. */
const Refusal = Schema.decodeUnknownOption(ProvisionFailure)

/** A failure another plugin answered: its `message` and `hint` are the recovery path a person reads. */
const MessageOf = Schema.decodeUnknownOption(Schema.Struct({ message: Schema.String, hint: Schema.optionalKey(Schema.String) }))

/**
 * The key a machine opens a delivery with. Provisioning reuses drop's key registry (`drop.keys.register`, which a machine
 * calls on the installation that sends to it) and drop's installation key name, instead of asking every machine to
 * register a second key: a machine that can already receive a sealed drop can receive a provisioned credential, and the
 * alias is the one drop's own refusals name. The value stays `Redacted` from the secret store to the opening call.
 */
const provisioningKeyAlias = 'secret:DROP_KEY'

const failure = (reason: ProvisionFailure['reason'], message: string, hint: string) => new ProvisionFailure({ reason, message, hint })

const notEnrolled = (message: string, hint: string) => failure('not-enrolled', message, hint)

const unknownReceipt = (id: string) =>
  failure('unknown-receipt', `no provisioning receipt ${id}`, 'List the receipts with `notre accounts provision list` and use one of those ids.')

const transport = (message: string, hint: string) => failure('transport', message, hint)

const storage = (error: { readonly message: string; readonly hint: string }) => failure('storage', error.message, error.hint)

/**
 * Whether the plan's target is a machine this installation enrolled: a paired device that is confirmed, not revoked
 * and not expired. Anything else is `not-enrolled` with the one step that fixes it — never a fallback that sends anyway.
 */
export const enrollmentOf = (options: {
  readonly devices: ReadonlyArray<ProvisionDevice>
  readonly deviceId: string
  readonly now: number
}): { readonly enrolled: true; readonly label: string } | { readonly enrolled: false; readonly failure: ProvisionFailure } => {
  const device = options.devices.find(each => each.id === options.deviceId)
  if (device === undefined)
    return {
      enrolled: false,
      failure: notEnrolled(
        `no machine ${options.deviceId} is paired with this installation`,
        'Pair the machine first (`notre pair` on it), then check `notre devices list` and use the id it prints.',
      ),
    }
  if (device.revokedAt !== null)
    return {
      enrolled: false,
      failure: notEnrolled(`machine ${device.name} (${device.id}) was revoked`, 'Pair it again with a fresh link (`notre pair`), then plan again.'),
    }
  if (device.expiresAt !== null && device.expiresAt <= options.now)
    return {
      enrolled: false,
      failure: notEnrolled(`machine ${device.name} (${device.id}) expired`, 'Pair it again with a fresh link (`notre pair`), then plan again.'),
    }
  if (device.confirmedAt === null)
    return {
      enrolled: false,
      failure: notEnrolled(
        `machine ${device.name} (${device.id}) is waiting for its owner to compare the match code`,
        'Compare the code on both screens and confirm it (`notre devices confirm <id> --code XXXX-XXXX`), then plan again.',
      ),
    }
  return { enrolled: true, label: device.name }
}

export interface ProvisionDeps {
  readonly store: ProvisionStore
  readonly accounts: Store
  readonly policy: ProvisionPolicy
  readonly random: SecureRandom.SecureRandom['Service']
  readonly digest: Digest.Digest['Service']
  /** Where a credential's `secret:ALIAS` is resolved: the runtime chain, absent on an installation without secret stores. */
  readonly secrets: Option.Option<Secrets['Service']>
  /** The delivery path, absent until a transport is loaded: without one nothing leaves the machine. */
  readonly transport: Option.Option<ProvisionTransportShape>
  /** The sealing primitives, built once by the plugin so both sides derive the same key. */
  readonly crypto: Context.Context<ProvisionCrypto>
  readonly now: Effect.Effect<number>
}

const base32 = '0123456789abcdefghjkmnpqrstvwxyz'

const encodeBase32 = (bytes: Uint8Array): string => [...bytes].map(byte => base32[byte & 31]).join('')

const utf8 = new TextEncoder()

/** The plan's canonical fields, in a fixed order: the digest the owner approves is of exactly what the plan carries. */
const canonicalPlan = (receipt: {
  readonly receipt: string
  readonly account: string
  readonly provider: string
  readonly credentialKind: string
  readonly transfer: string
  readonly target: { readonly kind: string; readonly deviceId: string }
  readonly destination: { readonly kind: string; readonly alias?: string }
  readonly expiresAt: number
}): string =>
  [
    receipt.receipt,
    receipt.account,
    receipt.provider,
    receipt.credentialKind,
    receipt.transfer,
    `${receipt.target.kind}:${receipt.target.deviceId}`,
    receipt.destination.kind === 'secret-store' ? `secret-store:${receipt.destination.alias ?? ''}` : 'cli-login',
    String(receipt.expiresAt),
  ].join('\n')

/** How each official CLI is named to a person in a refusal hint. */
const cliNames = new Map<string, string>([
  ['claude', 'Claude Code'],
  ['codex', 'Codex'],
  ['opencode', 'OpenCode'],
  ['copilot', 'Copilot'],
  ['vibe', 'Mistral Vibe'],
  ['antigravity', 'Antigravity'],
])

/** Provisioning behaviour over the receipt table, the accounts table and the pairing registry. */
export const makeProvision = (deps: ProvisionDeps) => {
  const byReceipt = (id: string) =>
    deps.store.get(id).pipe(
      Effect.mapError(storage),
      Effect.flatMap(found => (Option.isSome(found) ? Effect.succeed(found.value) : Effect.fail(unknownReceipt(id)))),
    )

  /** The enrolled machines of this installation, resolved through the pairing registry (`devices.list`). */
  const devices = Effect.gen(function* () {
    const kernel = yield* Kernel
    const listed = yield* kernel.invokeEncoded('devices.list', {}).pipe(
      Effect.map(devices => DeviceList(devices)),
      Effect.catch(error =>
        isUnknownOperation(error)
          ? Effect.fail(
              notEnrolled(
                'nothing is enrolled with this installation: no pairing registry answers, so no other machine can be provisioned',
                'Enable the pairing registry (`notre plugins enable relay`), pair the machine (`notre pair`), then check `notre devices list`.',
              ),
            )
          : Effect.die(error),
      ),
    )
    if (Option.isNone(listed))
      return yield* notEnrolled(
        'the pairing registry answered in a shape this build does not read, so no machine counts as enrolled',
        'Check that the relay plugin is up to date (`notre doctor`), then retry.',
      )

    return listed.value.devices
  })

  const enrolledTarget = (target: { readonly kind: 'device'; readonly deviceId: string }) =>
    Effect.gen(function* () {
      const now = yield* deps.now
      const found = enrollmentOf({ devices: yield* devices, deviceId: target.deviceId, now })
      if (!found.enrolled) return yield* found.failure

      return found.label
    })

  /** The installation owner: `members.me` when it answers, the local participant when no membership plugin is loaded. */
  const requireOwner = Effect.gen(function* () {
    const invocation = yield* CurrentInvocation
    if ((yield* CallerGrant) !== undefined && !(yield* CallerOwner))
      return yield* failure(
        'not-owner',
        'only the installation owner may approve or read provisionings',
        "Approve it from the owner's own session (`notre accounts provision approve <receipt> --digest <digest>`), or ask them to.",
      )
    const kernel = yield* Kernel
    const me = yield* kernel.invokeEncoded('members.me', {}).pipe(
      Effect.map(Me),
      Effect.catch(error =>
        isUnknownOperation(error)
          ? Effect.succeed(Option.none<{ readonly installationOwner: boolean }>())
          : Effect.fail(failure('storage', 'membership could not be checked', 'Check that the members plugin is up to date, then retry.')),
      ),
    )
    if (Option.isSome(me) && me.value.installationOwner) return
    if (Option.isNone(me) && invocation.participant.id === 'local' && invocation.participant.kind === 'human') return
    return yield* failure(
      'not-owner',
      'only the installation owner may approve or read provisionings',
      "Approve it from the owner's own session (`notre accounts provision approve <receipt> --digest <digest>`), or ask them to.",
    )
  })

  /** No agent ever approves, sends or revokes a credential, whatever its exposure. */
  const refuseAgent = (what: string) =>
    Effect.gen(function* () {
      const invocation = yield* CurrentInvocation
      if (invocation.participant.kind !== 'agent') return
      return yield* failure(
        'agent-refused',
        `an agent may not ${what}`,
        'Ask the person who owns this installation to run it themselves: a credential leaves a machine only through their decision.',
      )
    })

  const plan = (input: ProvisionPlanInput) =>
    Effect.gen(function* () {
      const stored = yield* deps.accounts.get(input.account).pipe(Effect.mapError(storage))
      if (Option.isNone(stored))
        return yield* failure('unknown-account', `no account ${input.account}`, 'List the accounts with `notre accounts list` and use one of those ids.')
      const account = stored.value.account
      if (account.host !== localHost)
        return yield* failure(
          'not-local',
          `account ${account.id} lives on ${account.host}, so its credential is not on this machine`,
          `Provision it from ${account.host}, or add a local account with \`notre accounts add\`.`,
        )
      const credential = credentialOf(account)
      const rule = provisionRule(deps.policy, credential.provider, credential.credentialKind)
      if (rule.decision === 'refuse')
        return yield* failure(
          'policy',
          `${credential.provider} ${credential.credentialKind} may not be sent to another machine: ${rule.note}`,
          credential.credentialKind === 'cli-oauth-login'
            ? `Plan it with transfer "relay" (\`accounts.provision.plan\`): ${cliNames.get(credential.provider) ?? credential.provider} signs in on the target itself, and none of its login is copied.`
            : 'Send it to that machine by hand, or add the account with a provider the policy knows (`anthropic`, `openai`, `deepseek`, `openrouter`, `opencode-go`, `mistral`).',
        )
      if (input.transfer !== rule.decision)
        return yield* failure(
          'policy',
          `${credential.provider} ${credential.credentialKind} may not travel by ${input.transfer}: ${rule.note}`,
          rule.decision === 'relay'
            ? `Plan it with transfer "relay" (\`accounts.provision.plan\`): ${cliNames.get(credential.provider) ?? credential.provider} signs in on the target itself, and none of its login is copied.`
            : 'Plan it with transfer "copy" (`accounts.provision.plan`): the key itself moves, into the target secret store.',
        )
      if (input.transfer === 'copy' && input.destination.kind !== 'secret-store')
        return yield* failure(
          'destination',
          'a copied key lands in the target secret store, not in a file this installation writes',
          'Name the secret store alias it lands under: `destination: { "kind": "secret-store", "alias": "MISTRAL_API_KEY" }`, then plan again.',
        )
      if (input.transfer === 'relay' && input.destination.kind !== 'cli-login')
        return yield* failure(
          'destination',
          'a relayed sign-in leaves no credential here to store, so it has no secret store alias to land under',
          'Plan it with `destination: { "kind": "cli-login" }`, then plan again.',
        )
      if (input.transfer === 'copy' && account.secret === null)
        return yield* failure(
          'no-secret',
          `account ${account.id} has no secret reference, so there is no key to copy`,
          `Add the key first (\`notre accounts add --kind api --provider ${credential.provider} --secret secret:ALIAS\`), then plan again.`,
        )
      const targetLabel = yield* enrolledTarget(input.target)
      const now = yield* deps.now
      const ttl = Math.min(Math.max(input.ttlSeconds ?? defaultProvisionTtlSeconds, minProvisionTtlSeconds), maxProvisionTtlSeconds)
      const receipt = `prv_${encodeBase32(yield* deps.random.randomBytes(16))}`
      const expiresAt = now + ttl * 1_000
      const digest = yield* deps.digest.digestHex(
        Digest.sha256,
        utf8.encode(
          canonicalPlan({
            receipt,
            account: account.id,
            provider: credential.provider,
            credentialKind: credential.credentialKind,
            transfer: input.transfer,
            target: input.target,
            destination: input.destination,
            expiresAt,
          }),
        ),
      )
      const record: ProvisionReceipt = {
        receipt,
        account: account.id,
        provider: credential.provider,
        credentialKind: credential.credentialKind,
        transfer: input.transfer,
        target: input.target,
        targetLabel,
        destination: input.destination,
        state: 'proposed',
        digest,
        note: rule.note,
        createdAt: now,
        expiresAt,
        approvedAt: null,
        approvedBy: null,
        sentAt: null,
        receivedAt: null,
        revokedAt: null,
        revokedReason: null,
      }
      yield* deps.store.insert(record).pipe(Effect.mapError(storage))

      return record
    })

  /** A receipt past its lifetime moves to `expired` once, then answers why nothing more happens. */
  const fresh = (receipt: ProvisionReceipt) =>
    Effect.gen(function* () {
      const now = yield* deps.now
      if (receipt.expiresAt > now || provisionStep(receipt.state, 'expire') === null) return receipt
      const expired: ProvisionReceipt = { ...receipt, state: 'expired' }
      yield* deps.store.save(expired).pipe(Effect.mapError(storage))

      return expired
    })

  const approve = (input: { readonly receipt: string; readonly digest: string }) =>
    Effect.gen(function* () {
      yield* refuseAgent('approve a provisioning')
      yield* requireOwner
      const invocation = yield* CurrentInvocation
      const receipt = yield* fresh(yield* byReceipt(input.receipt))
      if (receipt.state === 'expired')
        return yield* failure(
          'expired',
          `receipt ${receipt.receipt} expired before it was approved`,
          'Plan it again (`accounts.provision.plan`) and approve the new one.',
        )
      if (provisionStep(receipt.state, 'approve') === null)
        return yield* failure(
          'not-approved',
          `receipt ${receipt.receipt} is ${receipt.state}, so there is nothing left to approve`,
          receipt.state === 'received'
            ? 'It already arrived: read it with `accounts.provision.list`, and remove the credential on that machine if it should not be there.'
            : 'Plan it again (`accounts.provision.plan`) if the credential should still travel.',
        )
      if (receipt.digest !== input.digest)
        return yield* failure(
          'not-approved',
          `the approval names digest ${input.digest}, but receipt ${receipt.receipt} is ${receipt.digest}`,
          'Approve the digest `accounts.provision.plan` answered, or plan again and approve the new one.',
        )
      const approved: ProvisionReceipt = { ...receipt, state: 'approved', approvedAt: yield* deps.now, approvedBy: invocation.participant.id }
      yield* deps.store.save(approved).pipe(Effect.mapError(storage))

      return approved
    })

  /**
   * The public key the receiving machine registered with this installation. Read through drop's registry, which is where a
   * paired machine publishes it; without an entry nothing can be sealed for it, so the send stops here.
   */
  const recipientKey = (target: { readonly kind: 'device'; readonly deviceId: string }) =>
    Effect.gen(function* () {
      const kernel = yield* Kernel
      const answered = yield* kernel.invokeEncoded('drop.keys.get', { target }).pipe(
        Effect.catch((error: unknown) => {
          if (isUnknownOperation(error))
            return Effect.fail(
              transport(
                'no key registry answers this installation, so nothing can be sealed for the machine',
                'Enable it (`notre plugins enable drop`), open notrecode once on that machine so it registers its key, then send again.',
              ),
            )
          const decoded = MessageOf(error)
          return Option.isSome(decoded)
            ? Effect.fail(
                transport(
                  `the machine’s key could not be read: ${decoded.value.message}`,
                  decoded.value.hint ?? 'Open NOTREcode once on that machine, then send again.',
                ),
              )
            : Effect.die(error)
        }),
      )
      const decoded = KeysGet(answered)
      if (Option.isNone(decoded))
        return yield* transport(
          'the key registry answered in a shape this build does not read, so nothing can be sealed for the machine',
          'Check that the drop plugin is up to date (`notre doctor`), then send again.',
        )
      if (decoded.value.key === null)
        return yield* transport(
          `machine ${target.deviceId} has not registered a key, so nothing can be sealed for it`,
          'Open NOTREcode once on that machine (it registers its key with this installation), then send again.',
        )

      return decoded.value.key
    })

  /** Reads the credential the plan names and seals it to the machine's key: ciphertext from here on. */
  const seal = (receipt: ProvisionReceipt, alias: string) =>
    Effect.gen(function* () {
      const stored = yield* deps.accounts.get(receipt.account).pipe(Effect.mapError(storage))
      const account = Option.isSome(stored) ? stored.value.account : undefined
      const reference = account?.secret ?? null
      if (reference === null)
        return yield* failure(
          'no-secret',
          `account ${receipt.account} has no secret reference now, so there is nothing to seal`,
          `Add the key again (\`notre accounts add --kind api --provider ${receipt.provider} --secret secret:ALIAS\`), or revoke this plan.`,
        )
      if (Option.isNone(deps.secrets))
        return yield* failure(
          'no-secret',
          'no secret store answers on this machine, so the credential cannot be read to send it',
          `Enable it (\`notre plugins enable secret-stores\`) and set ${reference}, then send again.`,
        )
      const resolved = yield* Effect.result(deps.secrets.value.resolve(reference))
      if (resolved._tag === 'Failure')
        return yield* failure('no-secret', `${reference} could not be resolved on this machine, so nothing was sealed`, resolved.failure.hint)
      const header: ProvisionEnvelopeHeader = {
        v: 1,
        receipt: receipt.receipt,
        account: receipt.account,
        provider: receipt.provider,
        credentialKind: receipt.credentialKind,
        transfer: receipt.transfer,
        target: receipt.target,
        alias,
        digest: receipt.digest,
        expiresAt: receipt.expiresAt,
      }
      return yield* sealProvision({ recipientKey: yield* recipientKey(receipt.target), header, value: Redacted.value(resolved.success) }).pipe(
        Effect.provideContext(deps.crypto),
      )
    }).pipe(Effect.withSpan('accounts provision seal', { attributes: { receipt: receipt.receipt, alias } }))

  /** Hands the sealed delivery to the transport and records the send; a receipt only moves once the envelope has left. */
  const carry = (receipt: ProvisionReceipt, sealed: SealedProvision, carrier: ProvisionTransportShape) =>
    Effect.gen(function* () {
      // A transport that reaches the machine answers that machine's refusal: an envelope sealed for another key, or one
      // that arrived too late, is the reason the owner reads. Anything else is a transport failure, never a lost receipt.
      yield* carrier.deliver({ receipt: receipt.receipt, sealed }).pipe(
        Effect.catch((error: unknown) => {
          const decoded = Refusal(error)
          if (Option.isSome(decoded)) return Effect.fail(decoded.value)
          const message = MessageOf(error)
          return Effect.fail(
            transport(
              Option.isSome(message) ? `the delivery could not be carried: ${message.value.message}` : 'the delivery could not be carried to the machine',
              Option.isSome(message)
                ? (message.value.hint ?? 'Check that the transport is up to date, then send again.')
                : 'Check that the transport is up to date, then send again.',
            ),
          )
        }),
      )
      const sent: ProvisionReceipt = { ...receipt, state: 'sent', sentAt: yield* deps.now }
      yield* deps.store.save(sent).pipe(Effect.mapError(storage))

      return sent
    }).pipe(Effect.withSpan('accounts provision carry', { attributes: { receipt: receipt.receipt } }))

  /**
   * The receiving machine's half: read the header without touching the ciphertext, refuse one that is past its lifetime or
   * for another receipt, open it with this machine's key and write the value to this machine's secret store under the
   * alias the header names. The value never appears in the answer, the receipt or a span.
   */
  const arrive = (receipt: string, delivery: ProvisionDelivery) =>
    Effect.gen(function* () {
      const now = yield* deps.now
      const header = yield* readProvisionHeader(delivery.sealed)
      if (header.receipt !== receipt)
        return yield* failure(
          'invalid',
          `the delivery is bound to receipt ${header.receipt}, not ${receipt}`,
          'Ask the owner to send the receipt you named, or read the one that arrived with `notre accounts provision list`.',
        )
      if (header.expiresAt <= now)
        return yield* failure(
          'expired',
          `the delivery of receipt ${receipt} expired at ${new Date(header.expiresAt).toISOString()}, so nothing was written`,
          'Ask the owner to plan it again and send the new one.',
        )
      if (header.transfer !== 'copy' || header.target.kind !== 'device')
        return yield* failure(
          'invalid',
          `receipt ${receipt} is not a credential to store on this machine`,
          'A copy lands in a secret store; a relayed sign-in is the target CLI’s own. Nothing was written.',
        )
      if (Option.isNone(deps.secrets))
        return yield* failure(
          'storage',
          'no secret store answers on this machine, so the credential has nowhere to go and nothing was written',
          'Enable it (`notre plugins enable secret-stores`), then ask for the send again.',
        )
      const privateKey = yield* Effect.result(deps.secrets.value.resolve(provisioningKeyAlias))
      if (privateKey._tag === 'Failure')
        return yield* failure('invalid', 'this machine holds no provisioning key, so a delivery sealed for it cannot be opened', privateKey.failure.hint)
      const opened = yield* openProvision({ privateKey: Redacted.value(privateKey.success), envelope: delivery.sealed, expect: { receipt } }).pipe(
        Effect.provideContext(deps.crypto),
      )
      const kernel = yield* Kernel
      const written = yield* kernel.invokeEncoded('secrets.set', { value: opened.value, alias: header.alias, replace: true }).pipe(
        Effect.catch((error: unknown) => {
          if (isUnknownOperation(error))
            return Effect.fail(
              failure(
                'storage',
                'no secret store is loaded, so the credential has nowhere to go and nothing was written',
                'Enable it (`notre plugins enable secret-stores`) on this machine, then ask for the send again.',
              ),
            )
          const decoded = MessageOf(error)
          return decoded._tag === 'Some'
            ? Effect.fail(
                failure(
                  'storage',
                  `the credential could not be written to this machine: ${decoded.value.message}`,
                  decoded.value.hint ?? 'Run `notre doctor`, then ask for the send again.',
                ),
              )
            : Effect.die(error)
        }),
      )
      const stored = SecretsSet(written)
      if (Option.isNone(stored))
        return yield* failure(
          'storage',
          'the secret store answered in a shape this build does not read, so nothing is recorded here',
          'Check that the secret-stores plugin is up to date (`notre doctor`), then run `notre secrets list`.',
        )
      const received: ProvisionReceipt = {
        receipt,
        account: header.account,
        provider: header.provider,
        credentialKind: header.credentialKind,
        transfer: header.transfer,
        target: header.target,
        targetLabel: 'this machine',
        destination: { kind: 'secret-store', alias: stored.value.alias },
        state: 'received',
        digest: header.digest,
        note: 'arrived sealed for this machine, from the installation whose owner approved it',
        createdAt: now,
        expiresAt: header.expiresAt,
        approvedAt: null,
        approvedBy: null,
        sentAt: null,
        receivedAt: now,
        revokedAt: null,
        revokedReason: null,
      }
      yield* deps.store.insert(received).pipe(Effect.mapError(storage))

      return received
    }).pipe(Effect.withSpan('accounts provision arrive', { attributes: { receipt } }))

  const send = (input: { readonly receipt: string }) =>
    Effect.gen(function* () {
      yield* refuseAgent('send a credential to another machine')
      yield* requireOwner
      const receipt = yield* fresh(yield* byReceipt(input.receipt))
      if (receipt.state === 'expired')
        return yield* failure(
          'expired',
          `receipt ${receipt.receipt} expired before it was sent`,
          'Plan it again (`accounts.provision.plan`) and approve the new one.',
        )
      if (provisionStep(receipt.state, 'send') === null)
        return yield* failure(
          'not-approved',
          `receipt ${receipt.receipt} is ${receipt.state}, not approved, so nothing may be sent`,
          'Approve it first (`accounts.provision.approve`), after reading the plan it answers.',
        )
      // The policy and the enrollment are read again: a row that changed, or a machine revoked since the plan, refuses here.
      const rule = provisionRule(deps.policy, receipt.provider, receipt.credentialKind)
      if (rule.decision !== receipt.transfer)
        return yield* failure(
          'policy',
          `the credential policy no longer allows a ${receipt.transfer} of ${receipt.provider} ${receipt.credentialKind}: ${rule.note}`,
          'Revoke this plan (`accounts.provision.revoke`) and plan it again to see what the policy allows now.',
        )
      yield* enrolledTarget(receipt.target)
      if (receipt.transfer === 'relay')
        return yield* transport(
          `receipt ${receipt.receipt} relays a sign-in, and this build carries no sign-in to another machine`,
          'A relayed credential is never copied: the target runs its provider’s CLI and signs in there with a device code. That path ships with the device-code chunk; revoke this plan (`accounts.provision.revoke`) if it should not wait.',
        )
      if (receipt.destination.kind !== 'secret-store')
        return yield* failure(
          'destination',
          'a copied credential lands in a secret store, so this plan has nowhere to go',
          'Plan it again (`accounts.provision.plan`) naming the alias it lands under.',
        )
      const alias = receipt.destination.alias
      // The transport is checked before the credential is read: with no delivery path, nothing is decrypted at all.
      const carrier = deps.transport
      if (Option.isNone(carrier))
        return yield* transport(
          `nothing left this machine: receipt ${receipt.receipt} is approved, and no provisioning transport is loaded`,
          'The approval stands until it expires; `accounts.provision.revoke` withdraws it. Enable a transport (the relay) to deliver it, sealed to the machine’s key.',
        )
      const sealed = yield* seal(receipt, alias)
      return yield* carry(receipt, sealed, carrier.value)
    }).pipe(Effect.withSpan('accounts provision send'))

  const receive = (input: { readonly receipt: string; readonly delivery?: ProvisionDelivery | undefined }) =>
    Effect.gen(function* () {
      yield* refuseAgent('receive a credential')
      const local = yield* deps.store.get(input.receipt).pipe(Effect.mapError(storage))
      if (Option.isSome(local)) {
        const receipt = yield* fresh(local.value)
        if (provisionStep(receipt.state, 'receive') === null)
          return yield* failure(
            'not-approved',
            `receipt ${receipt.receipt} is ${receipt.state}, so no delivery is waiting to be received`,
            receipt.state === 'received'
              ? 'It already arrived here: the credential is in this machine’s secret store, and a second delivery is not taken.'
              : 'Send it first (`accounts.provision.send`) on the machine that holds the credential.',
          )
        // This installation planned it: a delivery is only ever opened on the machine it was sealed for.
        return yield* transport(
          `the delivery of receipt ${receipt.receipt} has not arrived on this machine`,
          'Nothing was written. Delivery needs a provisioning transport (`ProvisionTransport`) on both machines; ask the owner to revoke the receipt if it should not travel.',
        )
      }
      // No receipt here: this machine is the target, and the transport carried the envelope to it.
      if (input.delivery === undefined) return yield* unknownReceipt(input.receipt)
      return yield* arrive(input.receipt, input.delivery)
    }).pipe(Effect.withSpan('accounts provision receive'))

  const revoke = (input: { readonly receipt: string; readonly reason?: string | undefined }) =>
    Effect.gen(function* () {
      yield* refuseAgent('revoke a provisioning')
      yield* requireOwner
      const receipt = yield* byReceipt(input.receipt)
      if (receipt.state === 'received')
        return yield* failure(
          'already-delivered',
          `receipt ${receipt.receipt} already arrived, so it cannot be recalled from here`,
          receipt.destination.kind === 'secret-store'
            ? `Remove the credential on that machine (\`notre secrets remove ${receipt.destination.alias}\` there).`
            : "Sign that machine's CLI out there; nothing of its login was ever sent.",
        )
      if (provisionStep(receipt.state, 'revoke') === null) return receipt
      const revoked: ProvisionReceipt = { ...receipt, state: 'revoked', revokedAt: yield* deps.now, revokedReason: input.reason ?? null }
      yield* deps.store.save(revoked).pipe(Effect.mapError(storage))

      return revoked
    })

  const list = (input: { readonly state?: ProvisionState | undefined; readonly limit?: number | undefined }) =>
    Effect.gen(function* () {
      yield* requireOwner
      const now = yield* deps.now
      const receipts = yield* deps.store.list({ state: input.state, limit: input.limit ?? 50, now }).pipe(Effect.mapError(storage))

      return { receipts }
    })

  return { plan, approve, send, receive, revoke, list }
}
