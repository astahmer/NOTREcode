import { seal } from '@notrecode/drop/seal'
import { CallerGrant, CallerOwner, CurrentInvocation, type Participant } from '@notrecode/kernel/invocation'
import { Kernel } from '@notrecode/kernel/kernel-service'
import type { Secrets } from '@notrecode/runtime-contracts/secrets'
import { type Context, Effect, Option, Redacted, Schema } from 'effect'
import type { Aead, Kdf, KeyAgreement, SecureRandom } from 'effect/crypto'
import type { Grant, GrantState } from './contracts.ts'
import { SharingFailure } from './contracts.ts'
import { closeProposed, notifyProposed } from './notification.ts'
import type { SharingStore } from './store.ts'

/**
 * The owner side: grants, their approval by a person, per-run resolution and the audit trail. A value exists as plain
 * text only inside `resolve`, between the store and the seal; it is never logged, stored or put in a span.
 */

export interface SharingDeps {
  readonly store: SharingStore
  readonly secrets: Secrets['Service']
  readonly crypto: Context.Context<KeyAgreement.KeyAgreement | Kdf.Kdf | Aead.Aead | SecureRandom.SecureRandom>
  readonly random: SecureRandom.SecureRandom['Service']
  readonly now: Effect.Effect<number>
  /** The run roots a resolution is answered for: participant ids of this installation's owner. */
  readonly owners: ReadonlyArray<string>
  readonly leaseTtlMs: number
}

const failure = (reason: SharingFailure['reason'], message: string, hint: string) => new SharingFailure({ reason, message, hint })

const base32 = '0123456789abcdefghjkmnpqrstvwxyz'
const idOf = (prefix: string, bytes: Uint8Array) => `${prefix}_${[...bytes].map(byte => base32[byte & 31]).join('')}`

/** The machine a request comes from: the installation that signed it, or the participant itself on a local call. */
const machineOf = (participant: Participant): string => participant.installation ?? participant.id

/** Whether a run on another machine is rooted at this installation's owner. */
const isOwnerRooted = (options: { readonly owner: string; readonly owners: ReadonlyArray<string> }) => options.owners.includes(options.owner)

const Me = Schema.decodeUnknownOption(Schema.Struct({ installationOwner: Schema.Boolean }))
const ResolvedError = Schema.decodeUnknownOption(Schema.Struct({ _tag: Schema.String, kind: Schema.optionalKey(Schema.String) }))
const isUnknownOperation = (error: unknown) => {
  const decoded = ResolvedError(error)
  return Option.isSome(decoded) && decoded.value._tag === 'ResolutionError' && decoded.value.kind === 'UnknownOperation'
}

const utf8 = new TextEncoder()

export const makeSharing = (deps: SharingDeps) => {
  /** A person, never an agent: a secret leaves this machine only through their decision. */
  const requirePerson = (what: string, command: string) =>
    Effect.gen(function* () {
      const invocation = yield* CurrentInvocation
      if (invocation.participant.kind === 'agent')
        return yield* failure('agent-refused', `an agent may not ${what}`, `Ask the person who owns this installation to run \`${command}\` themselves.`)
      if ((yield* CallerGrant) !== undefined && !(yield* CallerOwner))
        return yield* failure('not-owner', `only the installation owner may ${what}`, `Run \`${command}\` from the owner's own session.`)
      const me = yield* (yield* Kernel).invokeEncoded('members.me', {}).pipe(
        Effect.map(Me),
        Effect.catch(error =>
          isUnknownOperation(error)
            ? Effect.succeed(Option.none<{ readonly installationOwner: boolean }>())
            : Effect.fail(failure('storage', 'membership could not be checked', 'Check that the members plugin is up to date, then retry.')),
        ),
      )
      if (Option.isSome(me) && me.value.installationOwner) return invocation.participant.id
      if (Option.isNone(me) && invocation.participant.kind === 'human' && invocation.participant.installation === undefined) return invocation.participant.id
      return yield* failure('not-owner', `only the installation owner may ${what}`, `Run \`${command}\` from the owner's own session.`)
    })

  const byId = (id: string) =>
    Effect.flatMap(deps.store.getGrant(id), found =>
      Option.isSome(found)
        ? Effect.succeed(found.value)
        : Effect.fail(failure('unknown-grant', `no secret grant ${id}`, 'List the grants with `notre secrets grants list` and use one of those ids.')),
    )

  const list = (input: { readonly secret?: string; readonly machine?: string; readonly state?: GrantState }) =>
    Effect.map(deps.store.listGrants(input), grants => ({ grants }))

  const propose = (input: {
    readonly secret: string
    readonly machine: string
    readonly scope: string
    readonly machineLabel?: string
    readonly note?: string
  }) =>
    Effect.gen(function* () {
      const existing = yield* deps.store.findOpen(input)
      if (Option.isSome(existing)) return { grant: existing.value }
      const invocation = yield* CurrentInvocation
      const grant: Grant = {
        id: idOf('sgr', yield* deps.random.randomBytes(12)),
        secret: input.secret,
        machine: input.machine,
        machineLabel: input.machineLabel ?? null,
        scope: input.scope,
        state: 'proposed',
        note: input.note ?? null,
        proposedBy: invocation.participant.id,
        createdAt: yield* deps.now,
        approvedAt: null,
        approvedBy: null,
        revokedAt: null,
        lastUsedAt: null,
      }
      yield* deps.store.insertGrant(grant)
      yield* notifyProposed(grant)

      return { grant }
    }).pipe(Effect.withSpan('secret grant propose', { attributes: { secret: input.secret, scope: input.scope } }))

  const approve = (input: { readonly id: string }) =>
    Effect.gen(function* () {
      const person = yield* requirePerson('approve a secret grant', `notre secrets grants approve ${input.id}`)
      const grant = yield* byId(input.id)
      if (grant.state === 'active') return { grant }
      if (grant.state === 'revoked')
        return yield* failure(
          'invalid',
          `grant ${grant.id} was revoked`,
          `Propose it again (\`notre secrets grants propose ${grant.secret} --machine ${grant.machine} --scope ${grant.scope}\`), then approve the new one.`,
        )
      const at = yield* deps.now
      const approved: Grant = { ...grant, state: 'active', approvedAt: at, approvedBy: person }
      yield* deps.store.saveGrant(approved)
      yield* closeProposed({ grant: grant.id, at })

      return { grant: approved }
    }).pipe(Effect.withSpan('secret grant approve', { attributes: { grant: input.id } }))

  const revoke = (input: { readonly id: string; readonly confirm?: boolean }) =>
    Effect.gen(function* () {
      yield* requirePerson('revoke a secret grant', `notre secrets grants revoke ${input.id} --confirm`)
      const grant = yield* byId(input.id)
      if (input.confirm !== true) return { grant, leases: yield* deps.store.countLiveLeases(grant.id), applied: false }
      const now = yield* deps.now
      const revoked: Grant = grant.state === 'revoked' ? grant : { ...grant, state: 'revoked', revokedAt: now }
      yield* deps.store.saveGrant(revoked)
      if (grant.state === 'proposed') yield* closeProposed({ grant: grant.id, at: now })
      const leases = yield* deps.store.endLeases({ grant: grant.id, at: now })

      return { grant: revoked, leases, applied: true }
    }).pipe(Effect.withSpan('secret grant revoke', { attributes: { grant: input.id } }))

  const audit = (input: { readonly secret?: string; readonly machine?: string; readonly limit?: number }) =>
    Effect.map(deps.store.listAudit({ secret: input.secret, machine: input.machine, limit: input.limit ?? 100 }), entries => ({ entries }))

  const resolve = (input: {
    readonly secrets: ReadonlyArray<string>
    readonly scope: string
    readonly run: { readonly id: string; readonly owner: string }
    readonly key: string
  }) =>
    Effect.gen(function* () {
      const invocation = yield* CurrentInvocation
      const machine = machineOf(invocation.participant)
      const now = yield* deps.now
      const refuse = (reason: SharingFailure['reason'], message: string, hint: string) =>
        Effect.andThen(
          Effect.forEach(
            input.secrets,
            secret => deps.store.appendAudit({ secret, machine, scope: input.scope, run: input.run.id, lease: null, outcome: 'refused', reason, at: now }),
            { discard: true },
          ),
          Effect.fail(failure(reason, message, hint)),
        )
      if (!isOwnerRooted({ owner: input.run.owner, owners: deps.owners }))
        return yield* refuse(
          'not-owner-rooted',
          `run ${input.run.id} on ${machine} is rooted at ${input.run.owner}, not at this installation's owner`,
          'Start the run as the owner on that machine; a secret is shared only with runs the owner started.',
        )
      const grants = yield* Effect.forEach(input.secrets, secret =>
        Effect.map(deps.store.findOpen({ secret, machine, scope: input.scope }), found => ({ secret, grant: found })),
      )
      const missing = grants.filter(each => Option.isNone(each.grant) || each.grant.value.state !== 'active')
      if (missing.length > 0) {
        const names = missing.map(each => each.secret)
        const first = names[0] ?? ''
        return yield* refuse(
          'no-grant',
          `${machine} has no active grant for ${names.join(', ')} in scope ${input.scope}`,
          `On the owner machine, approve a grant: \`notre secrets grants propose ${first} --machine ${machine} --scope ${input.scope}\`, then \`notre secrets grants approve <id>\` (or the Secrets page).`,
        )
      }
      const active = grants.flatMap(each => (Option.isSome(each.grant) ? [each.grant.value] : []))
      const lease = idOf('sls', yield* deps.random.randomBytes(12))
      const expiresAt = now + deps.leaseTtlMs
      const sealed = yield* Effect.forEach(active, grant =>
        Effect.gen(function* () {
          const value = yield* deps.secrets
            .resolve(`secret:${grant.secret}`)
            .pipe(
              Effect.catchTag('SecretNotFound', () =>
                refuse('unknown-secret', `${grant.secret} is not stored on the owner machine`, `Store it there first: \`notre secrets set ${grant.secret}\`.`),
              ),
            )
          const envelope = yield* seal({
            recipientKey: input.key,
            header: { v: 1, dropId: `secret-lease:${lease}:${grant.secret}`, recipient: machine, kind: 'secret', expiresAt },
            plaintext: utf8.encode(Redacted.value(value)),
          }).pipe(
            Effect.provide(deps.crypto),
            Effect.mapError(error => failure('invalid', error.message, error.hint)),
          )

          return { secret: grant.secret, envelope }
        }),
      )
      yield* deps.store.insertLease({ id: lease, machine, run: input.run.id, grants: active.map(grant => grant.id), at: now })
      yield* Effect.forEach(
        active,
        grant =>
          Effect.andThen(
            deps.store.saveGrant({ ...grant, lastUsedAt: now }),
            deps.store.appendAudit({ secret: grant.secret, machine, scope: input.scope, run: input.run.id, lease, outcome: 'granted', reason: null, at: now }),
          ),
        { discard: true },
      )

      return { lease, expiresAt, sealed }
    }).pipe(Effect.withSpan('secret share resolve', { attributes: { scope: input.scope, secrets: input.secrets.length } }))

  const lease = (input: { readonly lease: string }) =>
    Effect.gen(function* () {
      const invocation = yield* CurrentInvocation
      const found = yield* deps.store.getLease(input.lease)
      const now = yield* deps.now

      if (Option.isNone(found) || found.value.machine !== machineOf(invocation.participant)) return { live: false }
      return { live: found.value.ended_at === null && found.value.issued_at + deps.leaseTtlMs > now }
    })

  return { list, propose, approve, revoke, audit, resolve, lease }
}
