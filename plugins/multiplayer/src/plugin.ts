import { contribute } from '@notrecode/kernel/contribution'
import { CallerGrant, callerRootedAtOwner, CurrentInvocation } from '@notrecode/kernel/invocation'
import { Kernel } from '@notrecode/kernel/kernel-service'
import { definePlugin } from '@notrecode/kernel/plugin'
import { whenLoaded } from '@notrecode/kernel/when-loaded'
import { exposeTools } from '@notrecode/runtime-contracts/exposure'
import { contributeUi } from '@notrecode/runtime-contracts/ui'
import { Clock, Effect, Option, Schema } from 'effect'
import {
  type ExposureCounts,
  type ExposureInventory,
  type ExposureKind,
  type ExposureRow,
  MultiplayerFailure,
  multiplayerExposure,
  multiplayerRevoke,
  multiplayerRevokeAll,
  multiplayerStatus,
  multiplayerSummary,
  operations,
  type RevokeAllResult,
  type RevokedRow,
  type SharingOption,
  sharingOptionKeys,
  type Unavailable,
} from './contracts.ts'
import { summaryOf } from './summary.ts'
import { headerChip, settingsSection } from './ui-metadata.ts'
import { isGuestSubject } from '@notrecode/runtime-contracts/guests'

/**
 * Multiplayer reads, never stores. Every row comes from the operation of the plugin that owns it (shareLinks.list,
 * invites.list, threads.access, orgs.rules.list, tunnel.status) called as the caller, and every revoke is that plugin's
 * own revoke, which checks its own rights. Two checks are this plugin's own, because the kernel does not re-check
 * exposure on a call between plugins: who is the installation owner (sees and revokes everyone's rows), and who may read
 * or stop the public URL (its starter or the owner, and only a caller whose grant reaches `tunnel.*`). Nothing runs at
 * setup: no timer, no fiber, no read until someone asks.
 */

export interface MultiplayerPluginOptions {
  /** Test and host injection: a fixed clock. Omitted uses the runtime's. */
  readonly now?: Effect.Effect<number> | undefined
}

const failure = (reason: MultiplayerFailure['reason'], message: string, hint: string) => new MultiplayerFailure({ reason, message, hint })

const forbiddenGuest = () =>
  failure('forbidden', 'a guest sees only the thread it was invited to, never what this installation shares', 'Ask the person who shared the thread.')

const forbiddenEverything = () =>
  failure(
    'forbidden',
    'only the installation owner can revoke what everyone shared',
    'Revoke what you shared with `notre multiplayer revoke-all --scope mine --yes`, or ask the installation owner.',
  )

/** One answer for a thread that does not exist and one the caller may not read: the summary never tells them apart. */
const unknownThread = () => failure('not-found', 'no such thread', 'Use a thread id from `notre threads list`.')

const forbiddenTunnel = () =>
  failure('forbidden', 'only the person who started the public URL, or the installation owner, can stop it', 'Ask them to run `notre tunnel stop`.')

// Wire shapes of the operations this plugin reads, decoded once; a drifted shape is reported, never guessed.
const ResolutionError = Schema.Struct({ _tag: Schema.Literal('ResolutionError'), kind: Schema.String })
const decodeResolution = Schema.decodeUnknownOption(ResolutionError)
const isUnknownOperation = (error: unknown) =>
  Option.match(decodeResolution(error), { onNone: () => false, onSome: value => value.kind === 'UnknownOperation' })
const Tagged = Schema.Struct({ _tag: Schema.String, reason: Schema.optionalKey(Schema.String), message: Schema.optionalKey(Schema.String) })
const decodeTagged = Schema.decodeUnknownOption(Tagged)
const Wrapped = Schema.Struct({ _tag: Schema.Literal('OperationFailed'), error: Schema.Unknown })
const decodeWrapped = Schema.decodeUnknownOption(Wrapped)
/**
 * The owning plugin's own failure: a call between plugins hands its declared error back inside `OperationFailed`, whose
 * own message is empty, so a refusal read at the wrapper would lose the plugin's words and its `forbidden` (M56). Read
 * as a tagged error; none when it is not one.
 */
const ownFailure = (error: unknown) => decodeTagged(Option.match(decodeWrapped(error), { onNone: () => error, onSome: wrapped => wrapped.error }))
const messageOf = (error: unknown) =>
  Option.match(ownFailure(error), {
    onNone: () => (error instanceof Error && error.message !== '' ? error.message : 'unexpected answer'),
    onSome: value => (value.message !== undefined && value.message !== '' ? value.message : (value.reason ?? value._tag)),
  })
const reasonOf = (error: unknown): MultiplayerFailure['reason'] =>
  Option.match(ownFailure(error), {
    onNone: () => 'failed',
    onSome: value => {
      if (value._tag === 'OperationDenied' || value.reason === 'forbidden') return 'forbidden'
      if (value.reason === 'not-found') return 'not-found'
      if (value.reason === 'invalid') return 'invalid'
      return 'failed'
    },
  })

const MembersMe = Schema.Struct({
  participant: Schema.String,
  subject: Schema.String,
  installationOwner: Schema.Boolean,
})
const ShareCreator = Schema.Struct({ id: Schema.String })
const ShareLinks = Schema.Array(
  Schema.Struct({
    id: Schema.String,
    thread: Schema.String,
    mode: Schema.String,
    protected: Schema.Boolean,
    createdBy: ShareCreator,
    createdAt: Schema.Int,
    expiresAt: Schema.NullOr(Schema.Int),
    revokedAt: Schema.NullOr(Schema.Int),
    lastViewedAt: Schema.NullOr(Schema.Int),
  }),
)
const Invites = Schema.Struct({
  invites: Schema.Array(
    Schema.Struct({
      id: Schema.String,
      thread: Schema.String,
      role: Schema.String,
      target: Schema.String,
      name: Schema.NullOr(Schema.String),
      createdBy: Schema.String,
      createdAt: Schema.Int,
      expiresAt: Schema.Int,
      status: Schema.String,
      joined: Schema.Array(Schema.Struct({ participant: Schema.String, name: Schema.NullOr(Schema.String), at: Schema.Int })),
    }),
  ),
})
type Invite = (typeof Invites.Type.invites)[number]
const Access = Schema.Struct({
  thread: Schema.String,
  org: Schema.NullOr(Schema.String),
  visibility: Schema.String,
  createdBy: Schema.NullOr(Schema.String),
  grants: Schema.Array(
    Schema.Struct({
      participant: Schema.String,
      rights: Schema.Array(Schema.String),
      grantedBy: Schema.String,
      at: Schema.Int,
      // members writes `null` for a share that stands until it is removed.
      until: Schema.optionalKey(Schema.NullOr(Schema.Int)),
    }),
  ),
  enforced: Schema.Boolean,
  /** What the caller may do on the thread. */
  rights: Schema.optionalKey(Schema.Array(Schema.String)),
  /**
   * Whether the caller may share the thread (members decides it as `threads.share`): read only to tell the header chip
   * whether Share is drawn beside it. Share draws on this, not on `manage`, which an org member holds through renaming
   * and archiving (PR #82 review); absent from a server before it, read as false.
   */
  mayShare: Schema.optionalKey(Schema.Boolean),
})
type Access = typeof Access.Type
const ThreadTitle = Schema.Struct({ title: Schema.optionalKey(Schema.NullOr(Schema.String)) })
const Origin = Schema.Struct({ origin: Schema.NullOr(Schema.String) })
const Tunnel = Schema.Struct({ url: Schema.NullOr(Schema.String), startedBy: Schema.NullOr(Schema.String), startedAt: Schema.NullOr(Schema.Int) })
const Profiles = Schema.Struct({ profiles: Schema.Array(Schema.Struct({ participant: Schema.String, name: Schema.String })) })
const Rule = Schema.Struct({
  org: Schema.String,
  project: Schema.String,
  role: Schema.String,
  // members' ProjectRule names who set it and when (`setBy`, `setAt`); the other names are read as well.
  setBy: Schema.optionalKey(Schema.NullOr(Schema.String)),
  setAt: Schema.optionalKey(Schema.NullOr(Schema.Int)),
  addedBy: Schema.optionalKey(Schema.NullOr(Schema.String)),
  createdBy: Schema.optionalKey(Schema.NullOr(Schema.String)),
  addedAt: Schema.optionalKey(Schema.NullOr(Schema.Int)),
  createdAt: Schema.optionalKey(Schema.NullOr(Schema.Int)),
})
const Rules = Schema.Union([Schema.Array(Rule), Schema.Struct({ rules: Schema.Array(Rule) })])
const Setting = Schema.Struct({ settings: Schema.Array(Schema.Struct({ key: Schema.String, plugin: Schema.String, value: Schema.Json })) })
const decodeAccess = Schema.decodeUnknownOption(Access)
const decodeInvites = Schema.decodeUnknownOption(Invites)
const decodeMembersMe = Schema.decodeUnknownOption(MembersMe)
const decodeOrigin = Schema.decodeUnknownOption(Origin)
const decodeProfiles = Schema.decodeUnknownOption(Profiles)
const decodeRules = Schema.decodeUnknownOption(Rules)
const decodeSetting = Schema.decodeUnknownOption(Setting)
const decodeShareLinks = Schema.decodeUnknownOption(ShareLinks)
const decodeThreadTitle = Schema.decodeUnknownOption(ThreadTitle)
const decodeTunnel = Schema.decodeUnknownOption(Tunnel)

/** A read that may be absent: `None` when the owning plugin is not loaded, a failure message when it refused or broke. */
type Read<A> = { readonly _tag: 'Read'; readonly value: A } | { readonly _tag: 'Absent' } | { readonly _tag: 'Refused'; readonly message: string }

/** What multiplayer passes another plugin's operation: plain JSON, encoded by that operation's own contract. */
type Input = { readonly [key: string]: Schema.Json }

const read = Effect.fn('multiplayer read')(function* <A>(
  operation: string,
  input: Input,
  decode: (output: Schema.Json) => Option.Option<A>,
): Effect.fn.Return<Read<A>, never, Kernel> {
  const kernel = yield* Kernel
  const answer = yield* kernel.invokeEncoded(operation, input).pipe(
    Effect.map(output => ({ _tag: 'Ok' as const, output })),
    Effect.catch(error => Effect.succeed(isUnknownOperation(error) ? { _tag: 'Absent' as const } : { _tag: 'Refused' as const, message: messageOf(error) })),
  )
  if (answer._tag !== 'Ok') return answer
  const decoded = decode(answer.output)
  if (Option.isNone(decoded)) return { _tag: 'Refused', message: `${operation} returned an answer multiplayer does not read` }

  return { _tag: 'Read', value: decoded.value }
})

const offReason = (source: string, plugin: string) => `${source} is not loaded; enable it with \`notre plugins enable ${plugin}\``

/** Who is asking: their ids (an agent acts for the person it runs for), whether they own the installation, and their grant. */
interface Caller {
  readonly ids: ReadonlySet<string>
  readonly admin: boolean
  readonly grant: ReadonlySet<string> | undefined
}

const callerOf = Effect.gen(function* () {
  const invocation = yield* CurrentInvocation
  if (isGuestSubject(invocation.participant.id)) return yield* forbiddenGuest()
  const rooted = yield* callerRootedAtOwner
  const grant = yield* CallerGrant
  const me = yield* read('members.me', {}, decodeMembersMe)
  const ids = new Set([invocation.participant.id])
  if (me._tag === 'Read') ids.add(me.value.subject).add(me.value.participant)
  // Members decides who owns the installation, as invites does; without it there is one person, the owner's own session.
  const admin = me._tag === 'Read' ? me.value.installationOwner : me._tag === 'Absent' && rooted

  return { ids, admin, grant } satisfies Caller
})

/** May this caller read the public URL at all: the kernel does not re-check `tunnel.*`'s admin exposure between plugins. */
const reachesTunnel = (caller: Caller, operation: string) => caller.grant === undefined || caller.grant.has(operation)

const roleOfRights = (rights: ReadonlyArray<string>) => (rights.length === 0 ? 'none' : rights.join(', '))

/** `https://box.ts.net/` and `https://box.ts.net` name one origin; a value that is no URL stays as written. */
const originOf = (url: string) => (URL.canParse(url) ? new URL(url).origin : url)

/**
 * An invitation still reaches its thread while its link redeems, or after it expired while a guest it let in stays signed
 * in: expiry ends the link, never the sessions (only `invites.revoke` does). Revoked is gone.
 */
const liveInvite = (invite: Invite) => invite.status === 'pending' || invite.status === 'joined' || (invite.status === 'expired' && invite.joined.length > 0)

export const makeMultiplayerPlugin = (options: MultiplayerPluginOptions = {}) =>
  definePlugin({
    id: 'multiplayer',
    version: '1.0.0',
    operations,
    setup: Effect.sync(() => {
      const now = options.now ?? Clock.currentTimeMillis

      /** The rows this caller may see, from every source; `thread` narrows to one thread. */
      const inventory = (caller: Caller, thread: string | undefined, withTunnel: boolean) =>
        Effect.gen(function* () {
          const at = yield* now
          const unavailable: Array<Unavailable> = []
          const rows: Array<ExposureRow> = []
          const mine = (id: string | null) => caller.admin || (id !== null && caller.ids.has(id))

          const [links, invites, origin] = yield* Effect.all(
            [
              read('shareLinks.list', thread === undefined ? {} : { thread }, decodeShareLinks),
              read('invites.list', thread === undefined ? {} : { thread }, decodeInvites),
              read('web.publicOrigin', {}, decodeOrigin),
            ],
            { concurrency: 'unbounded' },
          )

          if (links._tag === 'Absent') unavailable.push({ source: 'share-links', reason: offReason('share-links', 'share-links') })
          else if (links._tag === 'Refused') unavailable.push({ source: 'share-links', reason: links.message })
          else
            for (const link of links.value) {
              if (link.revokedAt !== null || (link.expiresAt !== null && link.expiresAt <= at) || !mine(link.createdBy.id)) continue
              rows.push({
                kind: 'public-page',
                id: link.id,
                thread: link.thread,
                title: null,
                org: null,
                sharedBy: link.createdBy.id,
                sharedByName: null,
                audience: link.protected ? 'Anyone with the link and passphrase' : 'Anyone with the link',
                role: `view (${link.mode})`,
                createdAt: link.createdAt,
                expiresAt: link.expiresAt,
                lastOpenedAt: link.lastViewedAt,
              })
            }

          if (invites._tag === 'Absent') unavailable.push({ source: 'invites', reason: offReason('invites', 'invites') })
          else if (invites._tag === 'Refused') unavailable.push({ source: 'invites', reason: invites.message })
          else
            for (const invite of invites.value.invites) {
              if (!liveInvite(invite) || !mine(invite.createdBy)) continue
              const lastJoined = invite.joined.reduce<number | null>((last, guest) => (last === null || guest.at > last ? guest.at : last), null)
              rows.push({
                kind: 'invitation',
                id: invite.id,
                thread: invite.thread,
                title: null,
                org: null,
                sharedBy: invite.createdBy,
                sharedByName: null,
                audience: invite.target === 'anyone' ? 'Anyone with the link' : (invite.name ?? 'One person'),
                role: invite.role,
                createdAt: invite.createdAt,
                expiresAt: invite.expiresAt,
                lastOpenedAt: lastJoined,
              })
              for (const guest of invite.joined)
                rows.push({
                  kind: 'guest',
                  id: guest.participant,
                  thread: invite.thread,
                  title: null,
                  org: null,
                  sharedBy: invite.createdBy,
                  sharedByName: null,
                  audience: guest.name ?? 'A guest',
                  role: invite.role,
                  createdAt: guest.at,
                  expiresAt: null,
                  lastOpenedAt: guest.at,
                })
            }

          // Person shares: the threads already in the inventory, or the one asked for (no operation lists every grant).
          const threads = [...new Set([...(thread === undefined ? [] : [thread]), ...rows.flatMap(row => (row.thread === null ? [] : [row.thread]))])]
          const accesses = yield* Effect.forEach(threads, id => read('threads.access', { thread: id }, decodeAccess), { concurrency: 4 })
          let membersOff = false
          threads.forEach((id, index) => {
            const access = accesses[index]
            if (access === undefined || access._tag !== 'Read') {
              if (access?._tag === 'Absent') membersOff = true
              return
            }
            for (const grant of access.value.grants) {
              if (grant.participant.startsWith('guest:') || grant.participant === access.value.createdBy || !mine(grant.grantedBy)) continue
              rows.push({
                kind: 'grant',
                id: grant.participant,
                thread: id,
                title: null,
                org: access.value.org,
                sharedBy: grant.grantedBy,
                sharedByName: null,
                audience: grant.participant,
                role: roleOfRights(grant.rights),
                createdAt: grant.at,
                expiresAt: grant.until ?? null,
                lastOpenedAt: null,
              })
            }
          })
          if (membersOff) unavailable.push({ source: 'members', reason: offReason('members', 'members') })

          // Project rules are team policy an owner or admin of the organization sets (members' `orgs.rules.*`). They follow
          // the list's one rule (M56): the installation owner reads every rule, an admin the rules they set themselves, a
          // member who set none nothing; members answers only the rules of the caller's organizations to begin with.
          if (thread === undefined) {
            const rules = yield* read('orgs.rules.list', {}, decodeRules)
            if (rules._tag === 'Absent') unavailable.push({ source: 'rules', reason: offReason('project rules', 'members') })
            else if (rules._tag === 'Refused') unavailable.push({ source: 'rules', reason: rules.message })
            else
              for (const rule of 'rules' in rules.value ? rules.value.rules : rules.value) {
                const setBy = rule.setBy ?? rule.addedBy ?? rule.createdBy ?? null
                if (!mine(setBy)) continue
                rows.push({
                  kind: 'rule',
                  id: rule.project,
                  thread: null,
                  title: null,
                  org: rule.org,
                  sharedBy: setBy,
                  sharedByName: null,
                  audience: `Organization ${rule.org} · every new thread of ${rule.project}`,
                  role: rule.role,
                  createdAt: rule.setAt ?? rule.addedAt ?? rule.createdAt ?? null,
                  expiresAt: null,
                  lastOpenedAt: null,
                })
              }
          }

          // The public URL: tunnel.status probes Tailscale, so only the full inventory reads it, never the summary.
          if (withTunnel && thread === undefined && reachesTunnel(caller, 'tunnel.status')) {
            const tunnel = yield* read('tunnel.status', {}, decodeTunnel)
            if (tunnel._tag === 'Refused') unavailable.push({ source: 'tunnel', reason: tunnel.message })
            if (tunnel._tag === 'Read' && tunnel.value.url !== null && mine(tunnel.value.startedBy))
              rows.push({
                kind: 'tunnel',
                id: 'tunnel',
                thread: null,
                title: null,
                org: null,
                sharedBy: tunnel.value.startedBy,
                sharedByName: null,
                audience: `The internet, at ${tunnel.value.url}`,
                role: 'sign-in or invitation',
                createdAt: tunnel.value.startedAt,
                expiresAt: null,
                lastOpenedAt: null,
              })
          }

          const named = yield* withNames(rows)

          return {
            admin: caller.admin,
            rows: named,
            unavailable,
            publicOrigin: origin._tag === 'Read' ? origin.value.origin : null,
          } satisfies ExposureInventory
        })

      /** Thread titles and people's names, read once per id; a reader without them keeps the ids. */
      const withNames = (rows: ReadonlyArray<ExposureRow>) =>
        Effect.gen(function* () {
          const threads = [...new Set(rows.flatMap(row => (row.thread === null ? [] : [row.thread])))]
          const titles = yield* Effect.forEach(threads, id => read('threads.get', { thread: id }, decodeThreadTitle), { concurrency: 4 })
          const titleOf = new Map(
            threads.map((id, index) => {
              const title = titles[index]
              return [id, title?._tag === 'Read' ? (title.value.title ?? null) : null] as const
            }),
          )
          const people = [
            ...new Set(
              rows.flatMap(row => [...(row.sharedBy === null ? [] : [row.sharedBy]), ...(row.kind === 'grant' && !row.id.startsWith('org:') ? [row.id] : [])]),
            ),
          ]
          const profiles = people.length === 0 ? ({ _tag: 'Absent' } as const) : yield* read('participants.resolve', { ids: people }, decodeProfiles)
          const nameOf = new Map(profiles._tag === 'Read' ? profiles.value.profiles.map(profile => [profile.participant, profile.name] as const) : [])
          // participants.resolve answers the id itself for someone with no name: that is no name, not a second copy of it.
          const sharerName = (id: string) => {
            const name = nameOf.get(id)
            return name === undefined || name === id ? null : name
          }

          return rows.map(row => ({
            ...row,
            title: row.thread === null ? null : (titleOf.get(row.thread) ?? null),
            sharedByName: row.sharedBy === null ? null : sharerName(row.sharedBy),
            audience: row.kind !== 'grant' ? row.audience : row.id.startsWith('org:') ? `Organization ${row.id.slice(4)}` : (nameOf.get(row.id) ?? row.id),
          }))
        })

      const exposure = (input: typeof multiplayerExposure.input.Type) =>
        Effect.gen(function* () {
          const caller = yield* callerOf
          return yield* inventory(caller, input.thread, true)
        })

      const countsOf = (rows: ReadonlyArray<ExposureRow>): ExposureCounts => {
        const count = (kind: ExposureKind) => rows.filter(row => row.kind === kind).length
        return {
          publicPages: count('public-page'),
          invitations: count('invitation'),
          guests: count('guest'),
          grants: count('grant'),
          rules: count('rule'),
          tunnel: count('tunnel'),
        }
      }

      const status = () =>
        Effect.gen(function* () {
          const caller = yield* callerOf
          const kernel = yield* Kernel
          const loaded = (operation: string) =>
            kernel.operation(operation).pipe(
              Effect.as(true),
              Effect.catch(() => Effect.succeed(false)),
            )
          const [shareLinks, invites, members, tunnel] = yield* Effect.all(
            [loaded('shareLinks.list'), loaded('invites.list'), loaded('threads.access'), loaded('tunnel.status')],
            { concurrency: 'unbounded' },
          )
          // One read per key: config.get refuses a whole batch when one key is unknown (a plugin that is off, a key not built yet).
          const settings = yield* Effect.forEach(sharingOptionKeys, key => read('config.get', { key }, decodeSetting), { concurrency: 'unbounded' })
          const options: Array<SharingOption> = sharingOptionKeys.map((key, index) => {
            const setting = settings[index]
            const plugin = key.slice(0, key.indexOf('.'))
            const found = setting?._tag === 'Read' ? setting.value.settings.find(entry => entry.key === key) : undefined
            return found === undefined ? { key, plugin, value: null, available: false } : { key, plugin: found.plugin, value: found.value, available: true }
          })
          const seen = yield* inventory(caller, undefined, false)

          return {
            admin: caller.admin,
            plugins: { shareLinks, invites, members, tunnel },
            options,
            counts: countsOf(seen.rows),
            unavailable: seen.unavailable,
            publicOrigin: seen.publicOrigin,
          }
        })

      /** One revoke through the plugin that owns the row; its own rights decide, its own reason comes back. */
      const revokeOne = (
        caller: Caller,
        row: { readonly kind: ExposureKind; readonly id: string; readonly thread?: string | null; readonly org?: string | null },
      ) =>
        Effect.gen(function* () {
          const kernel = yield* Kernel
          const call = (operation: string, input: Input, plugin: string) =>
            kernel.invokeEncoded(operation, input).pipe(
              Effect.asVoid,
              Effect.catch(error =>
                Effect.fail(
                  isUnknownOperation(error)
                    ? failure('unavailable', offReason(plugin, plugin), `Enable it with \`notre plugins enable ${plugin}\`, then retry.`)
                    : failure(reasonOf(error), `${operation} refused: ${messageOf(error)}`, 'Read the reason, then retry or ask whoever shared it.'),
                ),
              ),
            )
          const thread = row.thread ?? null
          switch (row.kind) {
            case 'public-page':
              yield* call('shareLinks.revoke', { id: row.id, confirm: true }, 'share-links')
              break
            case 'invitation':
              yield* call('invites.revoke', { id: row.id, confirm: true }, 'invites')
              break
            case 'guest': {
              // A guest is one browser of an invitation (`guest:<invite>:<n>`). A link for anyone keeps its other guests:
              // this one alone leaves (D86). A named person's invitation is that one guest, so it ends with it.
              const invite = /^guest:([^:]+):/u.exec(row.id)?.[1]
              if (invite === undefined)
                return yield* failure('invalid', `${row.id} is not a guest of an invitation`, 'Use an id from `notre multiplayer exposure`.')
              // The invitation's target picks the call; one that cannot be read is refused, never widened to the whole link.
              const listed = yield* read('invites.list', thread === null ? {} : { thread }, decodeInvites)
              if (listed._tag === 'Absent')
                return yield* failure('unavailable', offReason('invites', 'invites'), 'Enable it with `notre plugins enable invites`, then retry.')
              if (listed._tag === 'Refused') return yield* failure('failed', `invites.list refused: ${listed.message}`, 'Read the reason, then retry.')
              // M71 (D168): on a thread a phone was added to, the guest is still named for its first invitation; the one-person
              // invitation of this thread that lists it is what let it in here, and ending it ends this thread alone.
              const onThread = listed.value.invites.filter(each => thread === null || each.thread === thread)
              const found =
                onThread.find(each => each.id === invite) ??
                onThread.find(each => each.target === 'person' && each.joined.some(guest => guest.participant === row.id))
              if (found === undefined)
                return yield* failure('not-found', `no invitation ${invite} for ${row.id}`, 'Use an id from `notre multiplayer exposure`.')
              yield* found.target === 'anyone'
                ? call('invites.removeGuest', { id: found.id, guest: row.id, confirm: true }, 'invites')
                : call('invites.revoke', { id: found.id, confirm: true }, 'invites')
              break
            }
            case 'grant':
              if (thread === null)
                return yield* failure('invalid', 'a person share needs its thread', 'Pass `--thread <id>` from `notre multiplayer exposure`.')
              yield* call('threads.unshare', { thread, with: row.id }, 'members')
              break
            case 'rule':
              if (row.org === undefined || row.org === null)
                return yield* failure('invalid', 'a project rule needs its organization', 'Pass `--org <id>` from `notre multiplayer exposure`.')
              yield* call('orgs.rules.remove', { org: row.org, project: row.id }, 'members')
              break
            case 'tunnel': {
              if (!reachesTunnel(caller, 'tunnel.stop') || !reachesTunnel(caller, 'tunnel.status')) return yield* forbiddenTunnel()
              const tunnel = yield* read('tunnel.status', {}, decodeTunnel)
              if (tunnel._tag === 'Absent') return yield* failure('unavailable', offReason('tunnel', 'tunnel'), 'Nothing to stop.')
              if (tunnel._tag === 'Refused') return yield* failure('failed', tunnel.message, 'Retry.')
              if (!caller.admin && (tunnel.value.startedBy === null || !caller.ids.has(tunnel.value.startedBy))) return yield* forbiddenTunnel()
              yield* call('tunnel.stop', {}, 'tunnel')
              break
            }
          }

          return { kind: row.kind, id: row.id, thread } satisfies RevokedRow
        })

      const revoke = (input: typeof multiplayerRevoke.input.Type) =>
        Effect.gen(function* () {
          const caller = yield* callerOf
          return yield* revokeOne(caller, input)
        })

      const revokeAll = (input: typeof multiplayerRevokeAll.input.Type) =>
        Effect.gen(function* () {
          const caller = yield* callerOf
          const scope = input.scope ?? 'mine'
          if (scope === 'everything' && !caller.admin) return yield* forbiddenEverything()
          const seen = yield* inventory(caller, undefined, true)
          const owned = (row: ExposureRow) => scope === 'everything' || (row.sharedBy !== null && caller.ids.has(row.sharedBy))
          // Rules stay (team policy, nothing retroactive); a guest goes with its invitation.
          const planned = seen.rows.filter(row => row.kind !== 'rule' && owned(row))
          const invitations = new Set(planned.filter(row => row.kind === 'invitation').map(row => row.id))
          const targets = planned.filter(row => !(row.kind === 'guest' && invitations.has(/^guest:([^:]+):/u.exec(row.id)?.[1] ?? '')))
          if (input.confirm !== true) return { scope, confirmed: false, planned, revoked: [], failed: [] } satisfies RevokeAllResult
          const outcomes = yield* Effect.forEach(
            targets,
            row =>
              revokeOne(caller, row).pipe(
                Effect.map(revoked => ({ _tag: 'Revoked' as const, revoked })),
                Effect.catch(error =>
                  Effect.succeed({ _tag: 'Failed' as const, failed: { kind: row.kind, id: row.id, thread: row.thread, message: error.message } }),
                ),
              ),
            // One at a time: an invitation's revoke removes its grant before its sessions, and two at once race on that order.
            { concurrency: 1 },
          )

          return {
            scope,
            confirmed: true,
            planned,
            revoked: outcomes.flatMap(outcome => (outcome._tag === 'Revoked' ? [outcome.revoked] : [])),
            failed: outcomes.flatMap(outcome => (outcome._tag === 'Failed' ? [outcome.failed] : [])),
          } satisfies RevokeAllResult
        })

      const summary = (input: typeof multiplayerSummary.input.Type) =>
        Effect.gen(function* () {
          const invocation = yield* CurrentInvocation
          if (isGuestSubject(invocation.participant.id)) return yield* forbiddenGuest()
          const at = yield* now
          const [access, invites, links, origin, publicUrl] = yield* Effect.all(
            [
              read('threads.access', { thread: input.thread }, decodeAccess),
              read('invites.list', { thread: input.thread }, decodeInvites),
              read('shareLinks.list', { thread: input.thread }, decodeShareLinks),
              read('web.publicOrigin', {}, decodeOrigin),
              // The address the owner set: an origin other than it is a running public URL. A config read, never a tunnel probe.
              read('config.get', { key: 'web-auth.publicUrl' }, decodeSetting),
            ],
            { concurrency: 'unbounded' },
          )
          // members refused the thread (unknown, or not the caller's to read): no line, never `Private`. Without members
          // there is no access control to ask, and the line is built from what the other plugins answer.
          if (access._tag === 'Refused') return yield* unknownThread()
          const accessed: Access | null = access._tag === 'Read' ? access.value : null
          // `org:<id>` names every member of an organization (a project rule, a share with a team): that is the organization.
          const people =
            accessed === null
              ? 0
              : accessed.grants.filter(
                  grant => !grant.participant.startsWith('guest:') && !grant.participant.startsWith('org:') && grant.participant !== accessed.createdBy,
                ).length
          const orgGrant = accessed !== null && accessed.grants.some(grant => grant.participant.startsWith('org:'))
          const live = invites._tag === 'Read' ? invites.value.invites.filter(liveInvite) : []
          // A caller who may not list the invitations still sees that they exist: one guest grant pattern per invitation.
          const guestPatterns = accessed === null ? 0 : accessed.grants.filter(grant => grant.participant.startsWith('guest:')).length
          const guests = live.reduce((total, invite) => total + invite.joined.length, 0)
          const invitations = invites._tag === 'Read' ? live.filter(invite => invite.joined.length === 0).length : guestPatterns
          const publicPages =
            links._tag === 'Read' ? links.value.filter(link => link.revokedAt === null && (link.expiresAt === null || link.expiresAt > at)).length : 0
          const address = origin._tag === 'Read' ? origin.value.origin : null
          const setting = publicUrl._tag === 'Read' ? publicUrl.value.settings[0]?.value : undefined
          const setUrl = typeof setting === 'string' && setting !== '' ? setting : null

          const summarized = summaryOf({
            thread: input.thread,
            people,
            guests,
            invitations,
            publicPages,
            organization: orgGrant || (accessed !== null && accessed.enforced && accessed.visibility === 'shared' && accessed.org !== null),
            publicOrigin: address,
            // Unread setting: say the internet rather than under-warn.
            internet: address !== null && (setUrl === null || originOf(setUrl) !== originOf(address)),
          })
          return accessed?.mayShare === true ? { ...summarized, manages: true } : summarized
        })

      const exposures = exposeTools({
        name: 'multiplayer',
        entries: [
          {
            _tag: 'Tool',
            operation: multiplayerStatus.id,
            title: 'How this installation is shared',
            cli: { path: ['multiplayer', 'status'], default: true, capabilities: [] },
            render: {
              _tag: 'Text',
              lines: [
                'public pages {counts.publicPages} · invitations {counts.invitations} · guests {counts.guests} · people {counts.grants} · rules {counts.rules} · public URL {counts.tunnel}',
                'public address: {publicOrigin|default:none}',
                { each: 'options', lines: ['{key|pad:32}{value|default:-}  {plugin}{available|no: is off}'] },
                { each: 'unavailable', lines: [{ status: 'not checked: {source}: {reason}' }] },
                'next: notre multiplayer exposure · notre multiplayer revoke-all',
              ],
            },
          },
          {
            _tag: 'Tool',
            operation: multiplayerExposure.id,
            title: 'Active exposure',
            cli: { path: ['multiplayer', 'exposure'], capabilities: [] },
            render: {
              _tag: 'Table',
              rows: 'rows',
              columns: [
                { label: 'kind', value: '{kind}' },
                { label: 'thread', value: '{title|default:-}' },
                { label: 'shared by', value: '[[{sharedByName} · ]]{sharedBy|default:-}' },
                { label: 'audience', value: '{audience}' },
                { label: 'role', value: '{role}' },
                { label: 'expires', value: '{expiresAt|time|default:never}' },
                { label: 'id', value: '{id}' },
              ],
              empty: 'nothing is shared\nnext: share a thread from its Share button, or `notre invites create <thread>`',
              after: ['[[{@count|unless:0} shared · revoke one with `notre multiplayer revoke <kind> <id> --yes`]]'],
            },
          },
          {
            _tag: 'Tool',
            operation: multiplayerRevoke.id,
            title: 'Revoke one shared thing',
            destructive: true,
            cli: { path: ['multiplayer', 'revoke'], positional: ['kind', 'id'], capabilities: [] },
            render: { _tag: 'Text', lines: ['revoked {kind} {id}'] },
          },
          {
            _tag: 'Tool',
            operation: multiplayerRevokeAll.id,
            title: 'Revoke everything shared',
            destructive: true,
            cli: { path: ['multiplayer', 'revoke-all'], capabilities: [] },
            render: {
              _tag: 'Text',
              lines: [
                { each: 'planned', empty: 'nothing to revoke', lines: ['{kind|pad:13}{title|default:-|pad:28}{audience}'] },
                '{confirmed|no:preview only, nothing was revoked. Re-run with --yes to revoke these.}',
                { each: 'revoked', lines: [{ status: 'revoked {kind} {id}' }] },
                { each: 'failed', lines: [{ status: 'failed {kind} {id}: {message}' }] },
              ],
            },
          },
          {
            _tag: 'Tool',
            operation: multiplayerSummary.id,
            title: 'Who can reach a thread',
            cli: { path: ['multiplayer', 'summary'], positional: ['thread'], capabilities: [] },
            render: { _tag: 'Text', lines: ['{line}', '[[{detail}]]'] },
          },
        ],
      })

      return [
        contributeUi({ plugin: 'multiplayer', entries: [settingsSection, headerChip] }),
        contribute(multiplayerStatus).impl({ name: 'multiplayer', strength: 'default', run: status }),
        contribute(multiplayerExposure).impl({ name: 'multiplayer', strength: 'default', run: exposure }),
        contribute(multiplayerRevoke).impl({ name: 'multiplayer', strength: 'default', run: revoke }),
        contribute(multiplayerRevokeAll).impl({ name: 'multiplayer', strength: 'default', run: revokeAll }),
        contribute(multiplayerSummary).impl({ name: 'multiplayer', strength: 'default', run: summary }),
        whenLoaded(exposures),
      ]
    }),
  })
