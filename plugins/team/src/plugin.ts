import { KeyIdentities } from '@notrecode/runtime-contracts/key-identity'
import { LocalInstallation } from '@notrecode/federation/services'
import { notificationsAudience } from '@notrecode/runtime-contracts/notifications'
import { contributeUi } from '@notrecode/runtime-contracts/ui'
import { teamPanel } from './ui-metadata.ts'
import { makeRedactor } from '@notrecode/federation/redaction'
import {
  FederatedRequest,
  type PeerError,
  ResourceIds,
  allowPeerOperations,
  peersAsk,
  peersCall,
  peersDiscover,
  remoteThreadsCached,
  remoteThreadsRecord,
} from '@notrecode/federation/contracts'
import { contribute } from '@notrecode/kernel/contribution'
import { type InvokeError } from '@notrecode/kernel/errors'
import { Participants, CallerGrant, CurrentInvocation } from '@notrecode/kernel/invocation'
import { Kernel } from '@notrecode/kernel/kernel-service'
import { definePlugin } from '@notrecode/kernel/plugin'
import { whenLoaded } from '@notrecode/kernel/when-loaded'
import { resolveSetting } from '@notrecode/runtime-contracts/config-resolve'
import { exposeTools } from '@notrecode/runtime-contracts/exposure'
import { type Thread, threadsGet, threadsList } from '@notrecode/threads/contracts'
import { ChildProcessSpawner } from 'effect/process'
import { Clock, Effect, Match, Option, Result, Schema, Semaphore } from 'effect'
import { SqlClient } from 'effect/sql'
import {
  SignedRoster,
  type TeamAdminAction,
  type TeamFeedProblem,
  TeamFeedRow,
  TeamInviteCode,
  type TeamMember,
  TeamComment,
  type TeamRole,
  type TeamRoster,
  TeamFailure,
  teamCreate,
  teamDemote,
  teamInvite,
  teamJoin,
  teamLeave,
  teamLink,
  teamList,
  teamPick,
  teamPeerAdmin,
  teamPeerFeed,
  teamPeerJoin,
  teamPeerRoster,
  teamPolicy,
  teamPromote,
  teamRemove,
  teamRepos,
  teamResolve,
  teamComment,
  teamComments,
  teamFeed,
  teamRecent,
  teamSync,
  teamVisibility,
  operations,
} from './contracts.ts'
import { TeamAdmin, type TeamAdminAnswer } from './admin.ts'
import { CommitLinks } from './commit-links.ts'
import { TeamLink } from './link.ts'
import { TeamAudience, teamAudienceLimit, teamAudienceUnsupported } from './notification-audience.ts'
import { Comments } from './comments.ts'
import { Feed, type FeedRow, type FeedRun, defaultFeedTimeoutMs, feedTimeoutSetting } from './feed.ts'
import { Presence } from './presence.ts'
import { type IssuedShareRow, issuedShares, reconcile } from './grants.ts'
import { Resolve } from './resolve.ts'
import { revocationWatch } from './revoke.ts'
import { Roster, readRepoKey, repoRefKey } from './roster.ts'
import { makeTeamStore, migrateTeam, type TeamGrantRow, type TeamRow } from './store.ts'
import { Visibility } from './visibility.ts'
import { WallClock } from '@notrecode/runtime-contracts/wall-clock'

const defaultInviteTtlMs = 7 * 24 * 60 * 60 * 1_000

/** The members plugin's team mirror (M39, D104), called by id: the team plugin does not import another plugin's contracts. */
const orgsTeamsRecordId = 'orgs.teams.record'
const orgsTeamsForgetId = 'orgs.teams.forget'
/** `orgs.teams.record`'s answer when the team is recorded under an organization id. */
const isRecordedOrg = Schema.is(Schema.Struct({ org: Schema.String, recorded: Schema.Literal(true) }))

const toHex = (bytes: ArrayBuffer) => [...new Uint8Array(bytes)].map(byte => byte.toString(16).padStart(2, '0')).join('')
const hashCode = (code: string) => Effect.promise(() => crypto.subtle.digest('SHA-256', new TextEncoder().encode(code))).pipe(Effect.map(toHex))

/**
 * The organization id a new team is recorded as (M43): `team-`, the team's own id (the last segment of
 * `notre://<owner>/team/<id>`) in the characters an organization id allows, and 12 hex of a SHA-256 of the whole team id.
 * The segment is a uuid its owner picks, so another owner could reuse it; the digest names the owner too, and every
 * installation on the team still reads the same id. A team recorded before M43 under `team-<segment>` keeps that id: the
 * members plugin answers the id a team already holds.
 */
export const orgIdOf = (team: string) =>
  Effect.map(
    hashCode(team),
    digest =>
      `team-${(
        team
          .slice(team.lastIndexOf('/') + 1)
          .toLowerCase()
          .replaceAll(/[^a-z0-9._-]/gu, '-') || 'team'
      ).slice(0, 45)}-${digest.slice(0, 12)}`,
  )

const newCode = () => {
  const bytes = crypto.getRandomValues(new Uint8Array(18))
  return `mt_${btoa(String.fromCharCode(...bytes))
    .replaceAll('+', '-')
    .replaceAll('/', '_')
    .replaceAll('=', '')}`
}

const failure = (reason: TeamFailure['reason'], message: string, hint: string) => new TeamFailure({ reason, message, hint })

const decodeRoster = (value: Schema.Json) =>
  Effect.mapError(Schema.decodeUnknownEffect(SignedRoster)(value), () =>
    failure(
      'invalid',
      'the team owner answered with a roster this installation cannot read',
      'Both installations must run the same @notrecode/team contract; update the lagging one and join again.',
    ),
  )

/** A call from another installation's failure, mapped at the call site: the owner's own refusal keeps its reason and hint. */
const asTeamFailure =
  (operation: string) =>
  (error: PeerError | InvokeError): TeamFailure => {
    const refusedHere = (refusal: { readonly reason: string; readonly hint?: string | undefined }) =>
      failure('forbidden', `${operation} was refused: ${refusal.reason}`, refusal.hint ?? 'Ask the installation that owns the team to allow it.')
    const failedThere = (failed: { readonly reason: string; readonly hint: string }) =>
      failure('unreachable', `${operation} failed: ${failed.reason}`, failed.hint)
    return Match.valueTags(error, {
      PeerCallFailed: called =>
        Option.match(Schema.decodeUnknownOption(TeamFailure)(called.error), {
          onNone: () => failure('unreachable', `the owner installation refused ${operation}: ${JSON.stringify(called.error).slice(0, 300)}`, called.hint),
          onSome: refused => refused,
        }),
      HostUnreachable: unreachable => failure('unreachable', `${unreachable.url} could not be reached: ${unreachable.reason}`, unreachable.hint),
      OperationDenied: refusedHere,
      ApprovalRequired: refusedHere,
      InvalidInput: invalid => failure('invalid', invalid.message, invalid.hint ?? 'Check the invite code and the owner url, then retry.'),
      ResolutionError: unresolved =>
        failure(
          'unreachable',
          `${operation} needs the federation plugin on this installation: ${unresolved.message}`,
          unresolved.hint ?? 'Enable federation (plugins.builtin.federation.enabled), then retry.',
        ),
      PlanDrift: drift =>
        failure(
          'invalid',
          `${operation} is pinned to a plan this kernel no longer has (${drift.expected} → ${drift.actual})`,
          'Re-run without a pinned plan, then retry.',
        ),
      UnknownResource: failedThere,
      InvalidRecord: failedThere,
      FederationStorageFailure: storage => failure('unreachable', `${operation} failed: ${storage.message}`, storage.hint),
    })
  }

/**
 * A team is a signed peer roster of installations working on the same repository: no central server, no account. The
 * installation that created a team owns the roster, signs every version and mints single-use invite codes; a teammate
 * joins by pasting a code, verifies the signed roster itself and keeps it. Reading a roster over federation is allowed to
 * members; changing one only happens on the owning installation, never through a federated call. Off by default: the
 * runtime registers it with `enabledByDefault: false`, and every operation starts in `@admin`.
 */
export const teamPlugin = definePlugin({
  id: 'team',
  version: '0.1.0',
  operations,
  setup: Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient
    yield* migrateTeam
    const store = makeTeamStore({ sql })
    const identities = yield* KeyIdentities
    const local = yield* LocalInstallation
    const spawner = yield* ChildProcessSpawner.ChildProcessSpawner
    const now = Clock.currentTimeMillis
    // Built once, from this kernel's config: a title is free text, and the home a rule replaces is this installation's own.
    const redactor = yield* makeRedactor(undefined)
    const redact = (text: string) => redactor.text(text).text
    const writes = yield* Semaphore.make(1)
    /** One roster write at a time in this process, so two joins cannot both see the same free invite code. */
    const write = <A, E, R>(effect: Effect.Effect<A, E, R>) => Semaphore.withPermit(writes)(effect)

    /** Local-only operations: a peer's signed call must never edit a roster. */
    const requireLocal = Effect.gen(function* () {
      const peer = yield* Effect.serviceOption(FederatedRequest)
      if (Option.isNone(peer)) return
      return yield* failure(
        'forbidden',
        'a team roster changes only on the installation that owns it; a call from another installation cannot edit one',
        'Run the command there, or ask the team owner to change its roster.',
      )
    })

    /** The participant a call acts as; a roster entry names it, and a comment is authored by it. */
    const caller = () => Effect.map(CurrentInvocation, invocation => ({ participant: invocation.participant.id }))

    /**
     * The installation a comment's author came from (M37): a peer call's signed installation (or the installation key that
     * signed it), and this installation for a local caller, so a face is read for that person and no one else.
     */
    const authorInstallation = () =>
      Effect.gen(function* () {
        const participant = (yield* CurrentInvocation).participant
        const peer = yield* Effect.serviceOption(FederatedRequest)

        return Option.isSome(peer) ? (participant.installation ?? participant.id) : (participant.installation ?? local.identity.did)
      })

    /**
     * The installation a `team.peer.*` call comes from. The federation server verifies the signature of `participant.id`
     * only, so a peer call is bound to the key that signed it: `peers.ask` signs as the installation did, while a thread
     * share or agent mail signs with a participant key that names its installation. A peer call claiming any other
     * installation is refused — a freshly minted key must not read a team by naming its owner.
     */
    const peerInstallation = () =>
      Effect.gen(function* () {
        const participant = (yield* CurrentInvocation).participant
        const claimed = participant.installation ?? participant.id
        if (claimed === participant.id) return participant.id
        return yield* failure(
          'forbidden',
          `this call from another installation is signed by ${participant.id} but claims to act for ${claimed}`,
          'A team call is signed by the installation key it names: run the team command on that installation (`notre team feed` there).',
        )
      })

    const teamRow = (team: string) =>
      Effect.flatMap(store.team(team), row =>
        Option.isNone(row)
          ? Effect.fail(
              failure(
                'not-found',
                `no team ${team} on this installation`,
                'List teams with `notre team list`, or join one with `notre team join <url> <code>`.',
              ),
            )
          : Effect.succeed(row.value),
      )

    const requireCreator = (row: TeamRow) =>
      row.own
        ? Effect.void
        : Effect.fail(
            failure(
              'forbidden',
              `${row.team} is owned by ${row.owner}, not this installation`,
              'Only the installation that created the team edits its roster; ask its owner.',
            ),
          )

    /**
     * The roster a row holds. A field roster v2 added stays absent when the row has none: a v1 signature covers exactly
     * the payload without it, so adding `repos: undefined` there would silently stop verifying.
     */
    const rosterFrom = (row: TeamRow) =>
      Effect.map(store.members(row.team), (members): TeamRoster =>
        Object.assign(
          { team: row.team, name: row.name, repoKey: row.repoKey, version: row.version, members, issuedAt: row.issuedAt },
          row.repos === null ? undefined : { repos: row.repos },
          row.joinPolicy === null ? undefined : { joinPolicy: row.joinPolicy },
        ),
      )

    /** The roster a mutation starts from: a stored signature that no longer verifies is a refusal, never a silent rewrite. */
    const currentRoster = (row: TeamRow) =>
      Effect.gen(function* () {
        const roster = yield* rosterFrom(row)
        const verified = yield* Roster.verify({ identities, signed: { roster, signature: row.signature } })
        if (verified) return roster
        return yield* failure(
          'invalid',
          `the roster of ${row.team} does not verify against its owner key`,
          'The stored copy changed outside this installation; join the team again for a fresh signed roster, or recreate the team.',
        )
      })

    const nextVersion = (roster: TeamRoster, at: number, members: ReadonlyArray<TeamMember>): TeamRoster => ({
      ...roster,
      version: roster.version + 1,
      issuedAt: at,
      members,
    })

    /** Signs one roster version here (the owning installation only) and stores it with its members. */
    const persist = (options: { readonly row: TeamRow; readonly roster: TeamRoster }) =>
      Effect.gen(function* () {
        const signed = yield* Roster.sign({ identity: local.identity, roster: options.roster })
        yield* store.saveRoster({
          row: {
            ...options.row,
            name: signed.roster.name,
            repoKey: signed.roster.repoKey,
            repos: signed.roster.repos ?? null,
            joinPolicy: signed.roster.joinPolicy ?? null,
            version: signed.roster.version,
            signature: signed.signature,
            issuedAt: signed.roster.issuedAt,
          },
          members: signed.roster.members,
        })

        return signed
      })

    /**
     * One join path (M39, D104): every team this installation created or joined is also an organization, so Settings ›
     * Members and `notre orgs list` name the same teams the Team panel does. The roster stays the truth: the organization
     * is written from it whenever this installation stores a new version, and its members are never edited there. A person
     * of this installation is named as they joined; any other installation by its did. The installation that signs the
     * roster owns the organization. Written by operation id, so an installation without the members plugin just skips it.
     */
    /** The roster version last written per team, and the organization id it is recorded under (`org`), if any. */
    const recordedVersions = new Map<string, { readonly version: number; readonly org: string | undefined }>()
    const recordOrg = (row: TeamRow) =>
      Effect.gen(function* () {
        const kernel = yield* Kernel
        if (Option.isNone(yield* Effect.option(kernel.operation(orgsTeamsRecordId)))) return
        const members = yield* store.members(row.team)
        const seen = new Set<string>()
        const rows = members.flatMap(member => {
          const participant = member.installation === local.identity.did ? member.participant : member.installation
          if (seen.has(participant)) return []
          seen.add(participant)
          const role = member.installation === row.owner ? 'owner' : member.role === 'admin' ? 'admin' : 'member'
          return [{ participant, name: member.name, role, source: member.installation === local.identity.did ? 'local' : 'peer' }]
        })
        const proposed = yield* orgIdOf(row.team)
        const answer = yield* kernel.invokeEncoded(orgsTeamsRecordId, { org: proposed, team: row.team, name: row.name, members: rows })
        // Refused when the id is held by an organization people made or by another team: this team then names no org.
        // A team recorded before M43 answers the id it already holds, which is the one shown.
        const held = isRecordedOrg(answer) ? answer.org : undefined
        if (held === undefined) yield* Effect.logWarning(`team ${row.team} is not recorded: ${proposed} already names another organization`)
        recordedVersions.set(row.team, { version: row.version, org: held })
      }).pipe(Effect.catchCause(cause => Effect.logWarning(`team ${row.team} could not be recorded as an organization; the next team list retries`, { cause })))
    const forgetOrg = (team: string) =>
      Effect.gen(function* () {
        const recorded = recordedVersions.get(team)?.org
        recordedVersions.delete(team)
        const kernel = yield* Kernel
        if (Option.isNone(yield* Effect.option(kernel.operation(orgsTeamsForgetId)))) return
        // Named by team, the organization goes under whichever id it holds, a pre-M43 one included.
        yield* kernel.invokeEncoded(orgsTeamsForgetId, { org: recorded ?? (yield* orgIdOf(team)), team })
      }).pipe(Effect.catchCause(cause => Effect.logWarning(`the organization of team ${team} could not be removed`, { cause })))

    const create = (input: typeof teamCreate.input.Type) =>
      Effect.gen(function* () {
        yield* requireLocal
        const who = yield* caller()
        return yield* write(
          Effect.gen(function* () {
            const repoKey = yield* readRepoKey({ project: input.project, spawner })
            const existing = (yield* store.teams()).find(row => row.own && row.repoKey === repoKey)
            if (existing !== undefined)
              return yield* failure(
                'invalid',
                `this installation already owns team ${existing.team} for ${repoKey}`,
                'List it with `notre team list`, invite with `notre team invite <team>`, or join the existing team instead of creating a second one.',
              )
            const at = yield* now
            const roster: TeamRoster = {
              team: ResourceIds.of({ owner: local.identity.did, kind: 'team', id: WallClock.randomId() }),
              name: input.name ?? repoKey.slice(repoKey.lastIndexOf('/') + 1),
              repoKey,
              repos: [repoKey],
              // A new team takes join requests rather than codes: the safest default that still lets a person ask.
              joinPolicy: input.joinPolicy ?? 'request',
              version: 1,
              issuedAt: at,
              members: [
                {
                  installation: local.identity.did,
                  url: local.url,
                  participant: who.participant,
                  person: who.participant,
                  name: who.participant,
                  role: 'admin',
                  joinedAt: at,
                },
              ],
            }
            const signed = yield* Roster.sign({ identity: local.identity, roster })
            yield* store.saveRoster({
              row: {
                team: roster.team,
                owner: local.identity.did,
                own: true,
                project: input.project,
                name: roster.name,
                repoKey,
                repos: roster.repos ?? null,
                joinPolicy: roster.joinPolicy ?? null,
                version: roster.version,
                signature: signed.signature,
                issuedAt: at,
                createdAt: at,
              },
              members: signed.roster.members,
            })
            yield* Effect.flatMap(teamRow(roster.team), recordOrg)

            return signed
          }),
        )
      })

    /**
     * Mints one code for a team this installation owns. Runs under the roster permit: `team.invite` calls it here, and so
     * does the owner applying an admin's forwarded invite.
     */
    const mintInvite = (options: { readonly row: TeamRow; readonly ttlMs?: number | undefined }) =>
      Effect.gen(function* () {
        yield* requireCreator(options.row)
        const at = yield* now
        yield* store.pruneInvites(at)
        const code = newCode()
        const expiresAt = at + (options.ttlMs ?? defaultInviteTtlMs)
        yield* store.putInvite({ codeHash: yield* hashCode(code), team: options.row.team, createdAt: at, expiresAt, usedAt: null })

        return { team: options.row.team, code, expiresAt }
      })

    /**
     * Runs one roster action: here when this installation owns the team, through `team.peer.admin` to the owner when it is a
     * team this installation joined — the owner holds and signs the roster, so it applies the action for an admin and
     * answers the re-signed roster (or the code it minted). Nothing is queued: an owner that does not answer is
     * `unreachable` with the next step, and a caller that is not an admin there is `forbidden`.
     */
    const adminAction = (options: {
      readonly team: string
      readonly action: TeamAdminAction
      readonly payload: Schema.Json
      readonly local: (row: TeamRow) => Effect.Effect<TeamAdminAnswer, TeamFailure, Kernel>
    }): Effect.Effect<TeamAdminAnswer, TeamFailure, Kernel> =>
      Effect.gen(function* () {
        yield* requireLocal
        const row = yield* teamRow(options.team)
        if (row.own) return yield* write(options.local(row))
        const roster = yield* currentRoster(row)
        const owner = roster.members.find(member => member.installation === row.owner)
        if (owner === undefined)
          return yield* failure(
            'unreachable',
            `the roster of ${row.team} does not list the installation that owns it, so ${options.action} cannot be forwarded`,
            'Ask the owner for a fresh signed roster (`notre team feed`), or join the team again; a roster always names its owner.',
          )
        const kernel = yield* Kernel
        const answer = yield* kernel
          .invoke(peersAsk, { url: owner.url, operation: teamPeerAdmin.id, input: { team: row.team, action: options.action, input: options.payload } })
          .pipe(Effect.mapError(asTeamFailure(teamPeerAdmin.id)))
        const decoded = yield* decodeAnswer(Schema.Union([TeamInviteCode, SignedRoster]), teamPeerAdmin.id)(answer)
        if ('signature' in decoded && decoded.roster.version > row.version)
          // The owner just signed this version: keep it, so the next call here starts from the current roster.
          yield* write(
            store.saveRoster({
              row: {
                ...row,
                name: decoded.roster.name,
                repoKey: decoded.roster.repoKey,
                version: decoded.roster.version,
                signature: decoded.signature,
                issuedAt: decoded.roster.issuedAt,
              },
              members: decoded.roster.members,
            }),
          )

        return decoded
      })

    const invite = (input: typeof teamInvite.input.Type) =>
      Effect.gen(function* () {
        const answer = yield* adminAction({
          team: input.team,
          action: 'invite',
          payload: TeamAdmin.payloadOf({ action: 'invite', ttlMs: input.ttlMs }),
          local: row => mintInvite({ row, ttlMs: input.ttlMs }),
        })
        return yield* TeamAdmin.inviteOf(answer)
      })

    /**
     * Where a join goes and what it presents: a team link names the team and the owner's url, while a url with a code names
     * both itself and the team through the code. A link that names no team is refused before anything is sent.
     */
    const joinTargetOf = (input: typeof teamJoin.input.Type) =>
      Effect.gen(function* () {
        if (input.link === undefined) {
          if (input.url === undefined || input.code === undefined)
            return yield* failure(
              'invalid',
              'this join names neither a team link nor an owner url with a code',
              'Pass a link (`notre team link <team>` prints one), or a url with the code `notre team invite` minted.',
            )
          return { url: input.url, code: input.code }
        }
        const parsed = TeamLink.parse(input.link)
        if (Result.isFailure(parsed)) return yield* parsed.failure

        return { url: parsed.success.url, team: parsed.success.team }
      })

    const join = (input: typeof teamJoin.input.Type) =>
      Effect.gen(function* () {
        yield* requireLocal
        const who = yield* caller()
        const kernel = yield* Kernel
        const target = yield* joinTargetOf(input)
        // A link presents the team it names; a url with a code lets the code name the team itself. The person this
        // installation acts for, when it names one: omitted means the participant itself.
        const joiner = Object.assign(
          { url: local.url, participant: who.participant, name: input.name ?? who.participant },
          input.person === undefined ? undefined : { person: input.person },
        )
        const payload = 'code' in target ? { ...joiner, code: target.code } : { ...joiner, team: target.team }
        const answer = yield* kernel
          .invoke(peersAsk, { url: target.url, operation: teamPeerJoin.id, input: payload })
          .pipe(Effect.mapError(asTeamFailure(teamPeerJoin.id)))
        const signed = yield* decodeRoster(answer)
        const owner = Roster.ownerOfTeam(signed.roster.team)
        if (owner === undefined)
          return yield* failure(
            'invalid',
            `${signed.roster.team} does not name an owner installation key`,
            'The owner answered with a team id this installation cannot verify; update both installations.',
          )
        const verified = yield* Roster.verify({ identities, signed })
        if (!verified)
          return yield* failure(
            'invalid',
            `the roster of ${signed.roster.team} does not verify against ${owner}`,
            'The answer is not signed by the key its team id names: retry, and update both installations if it keeps failing.',
          )
        const mine = signed.roster.members.find(member => member.installation === local.identity.did)
        if (mine === undefined)
          return yield* failure(
            'invalid',
            `the roster the owner answered with does not list this installation (${local.identity.did})`,
            'Ask the owner for a new invite code and join again.',
          )
        const at = yield* now
        yield* write(
          store.saveRoster({
            row: {
              team: signed.roster.team,
              owner,
              own: false,
              project: null,
              name: signed.roster.name,
              repoKey: signed.roster.repoKey,
              repos: signed.roster.repos ?? null,
              joinPolicy: signed.roster.joinPolicy ?? null,
              version: signed.roster.version,
              signature: signed.signature,
              issuedAt: signed.roster.issuedAt,
              createdAt: at,
            },
            members: signed.roster.members,
          }),
        )
        yield* Effect.flatMap(teamRow(signed.roster.team), recordOrg)

        return signed
      })

    /** Where the installation that owns a joined team answers: the roster lists it, and its url is the one peers call. */
    const ownerUrlOf = (row: TeamRow) =>
      Effect.gen(function* () {
        const roster = yield* currentRoster(row)
        const owner = roster.members.find(member => member.installation === row.owner)
        if (owner === undefined)
          return yield* failure(
            'invalid',
            `${row.team} names ${row.owner} as its owner, and its roster does not list that installation`,
            'Refresh the roster with `notre team feed`, or join the team again with its link for a fresh signed copy.',
          )

        return owner.url
      })

    const link = (input: typeof teamLink.input.Type) =>
      Effect.gen(function* () {
        const row = yield* teamRow(input.team)
        // The link names the installation that signs the roster, so a joined installation answers with the owner's url.
        const url = row.own ? local.url : yield* ownerUrlOf(row)

        return { team: row.team, link: TeamLink.format({ team: row.team, url }), url }
      })

    const list = () =>
      Effect.gen(function* () {
        const rows = yield* store.teams()
        const picked = yield* store.pickOf((yield* caller()).participant)
        return yield* Effect.forEach(rows, row =>
          Effect.gen(function* () {
            const roster = yield* rosterFrom(row)
            // A team stored before M39, or a version a feed or a peer's join brought, is written to its organization here.
            if (recordedVersions.get(row.team)?.version !== row.version) yield* recordOrg(row)
            const org = recordedVersions.get(row.team)?.org

            const signed = { roster, signature: row.signature }
            return {
              signed,
              verified: yield* Roster.verify({ identities, signed }),
              own: row.own,
              project: row.project,
              // One person's two installations read as one person: a roster groups by person, never by installation.
              people: Roster.people(roster.members),
              self: local.identity.did,
              ...(row.team === picked ? { picked: true } : {}),
              ...(org === undefined ? {} : { org }),
            }
          }),
        )
      })

    /**
     * Remembers the team the caller works in (M39, D105): by id, by name (any case), or by its number in `team.list`
     * order, so `/team 2` and `/team Beta` pick the same one the panel's switcher would.
     */
    const pick = (input: typeof teamPick.input.Type) =>
      Effect.gen(function* () {
        yield* requireLocal
        const who = yield* caller()
        const rows = yield* store.teams()
        const wanted = input.team.trim()
        const byNumber = /^\d+$/u.test(wanted) ? rows[Number(wanted) - 1] : undefined
        const found = rows.find(row => row.team === wanted) ?? rows.find(row => row.name.toLowerCase() === wanted.toLowerCase()) ?? byNumber
        if (found === undefined)
          return yield* failure(
            'not-found',
            `no team ${wanted} on this installation`,
            rows.length === 0
              ? 'Create one with `notre team create`, or join one with `notre team join <link>`.'
              : `Pick one of ${rows.map((row, index) => `${index + 1} ${row.name}`).join(', ')}.`,
          )
        yield* store.setPick({ participant: who.participant, team: found.team, at: yield* now })

        return { team: found.team, name: found.name }
      })

    const leave = (input: typeof teamLeave.input.Type) =>
      Effect.gen(function* () {
        yield* requireLocal
        return yield* write(
          Effect.gen(function* () {
            const row = yield* teamRow(input.team)
            if (row.own) {
              const roster = yield* currentRoster(row)
              if (roster.members.length > 1)
                return yield* failure(
                  'forbidden',
                  `${input.team} still has ${roster.members.length} members`,
                  'Remove the other members first (`notre team remove <team> <member>`); the installation that owns a team ends it once it is alone.',
                )
            }
            // Forgetting a team takes back every share this installation issued for it, then drops its rows.
            yield* revokeTeam(row)
            yield* store.deleteTeam(row.team)
            yield* forgetOrg(row.team)

            return { team: row.team, left: true }
          }),
        )
      })

    /** Drops one member of a team this installation owns. Runs under the roster permit, for a local call and for a forwarded one. */
    const removeMember = (input: { readonly team: string; readonly member: string }) =>
      Effect.gen(function* () {
        const row = yield* teamRow(input.team)
        yield* requireCreator(row)
        const roster = yield* currentRoster(row)
        const target = roster.members.find(member => member.installation === input.member)
        if (target === undefined)
          return yield* failure('not-found', `${input.member} is not a member of ${input.team}`, 'List the members with `notre team list`.')
        if (input.member === local.identity.did)
          return yield* failure(
            'forbidden',
            'the installation that owns the roster cannot remove itself',
            'Leave the team instead (`notre team leave <team>`); that is only possible once it is the last member.',
          )
        const admins = roster.members.filter(member => member.role === 'admin').length
        if (target.role === 'admin' && admins === 1)
          return yield* failure(
            'invalid',
            `removing ${input.member} would leave ${input.team} with no admin`,
            'Promote another member to admin first (`notre team promote <team> <member>`), then remove this one.',
          )
        const at = yield* now
        const signed = yield* persist({
          row,
          roster: nextVersion(
            roster,
            at,
            roster.members.filter(member => member.installation !== input.member),
          ),
        })
        // The removed member loses every grant at once: reconciling against the roster just written revokes them.
        yield* reconcileTeam(yield* teamRow(row.team))

        return signed
      })

    /** Gives one member of a team this installation owns a role. Runs under the roster permit, for a local call and for a forwarded one. */
    const changeRole = (input: { readonly team: string; readonly member: string; readonly role: TeamRole }) =>
      Effect.gen(function* () {
        const row = yield* teamRow(input.team)
        yield* requireCreator(row)
        const roster = yield* currentRoster(row)
        const target = roster.members.find(member => member.installation === input.member)
        if (target === undefined)
          return yield* failure('not-found', `${input.member} is not a member of ${input.team}`, 'List the members with `notre team list`.')
        if (target.role === input.role) return { roster, signature: row.signature }
        const admins = roster.members.filter(member => member.role === 'admin').length
        if (target.role === 'admin' && admins === 1)
          return yield* failure(
            'invalid',
            `the last admin of ${input.team} cannot be demoted`,
            'Promote another member to admin first (`notre team promote <team> <member>`); a team always has at least one admin.',
          )
        const at = yield* now
        const members = roster.members.map(member => (member.installation === input.member ? { ...member, role: input.role } : member))
        return yield* persist({ row, roster: nextVersion(roster, at, members) })
      })

    const remove = (input: typeof teamRemove.input.Type) =>
      Effect.gen(function* () {
        const answer = yield* adminAction({
          team: input.team,
          action: 'remove',
          payload: TeamAdmin.payloadOf({ action: 'remove', member: input.member }),
          local: row => removeMember({ team: row.team, member: input.member }),
        })
        return yield* TeamAdmin.rosterOf(answer)
      })

    const setRole = (input: { readonly team: string; readonly member: string; readonly role: TeamRole }) =>
      Effect.gen(function* () {
        const action = input.role === 'admin' ? 'promote' : 'demote'
        const answer = yield* adminAction({
          team: input.team,
          action,
          payload: TeamAdmin.payloadOf({ action, member: input.member }),
          local: row => changeRole({ team: row.team, member: input.member, role: input.role }),
        })
        return yield* TeamAdmin.rosterOf(answer)
      })

    /** Adds or removes one shared repository: the roster key stays the first one, so its signature covers both. */
    const changeRepos = (input: typeof teamRepos.input.Type) =>
      Effect.gen(function* () {
        yield* requireLocal
        return yield* write(
          Effect.gen(function* () {
            const row = yield* teamRow(input.team)
            yield* requireCreator(row)
            const roster = yield* currentRoster(row)
            const shared = Roster.reposOf(roster)
            const wanted =
              input.add !== undefined ? yield* repoRefKey({ value: input.add, spawner }) : yield* repoRefKey({ value: input.remove ?? '', spawner })
            if (input.remove !== undefined) {
              if (!shared.includes(wanted))
                return yield* failure(
                  'not-found',
                  `${input.team} does not share ${wanted}`,
                  `List the repositories it shares with \`notre team list\`; it shares ${shared.join(', ')}.`,
                )
              if (shared.length === 1)
                return yield* failure(
                  'invalid',
                  `${input.team} would share no repository at all`,
                  'A team is keyed by at least one repository; create another team instead, or add the new repository first.',
                )
            } else if (shared.includes(wanted)) {
              return { roster, signature: row.signature }
            }
            const repos = input.add !== undefined ? [...shared, wanted] : shared.filter(key => key !== wanted)
            const at = yield* now
            return yield* persist({ row, roster: { ...nextVersion(roster, at, roster.members), repoKey: repos[0]!, repos } })
          }),
        )
      })

    /** How a team takes new members, in the signed roster every member reads it from. */
    const setPolicy = (input: typeof teamPolicy.input.Type) =>
      Effect.gen(function* () {
        yield* requireLocal
        return yield* write(
          Effect.gen(function* () {
            const row = yield* teamRow(input.team)
            yield* requireCreator(row)
            const roster = yield* currentRoster(row)
            if (Roster.policyOf(roster) === input.joinPolicy) return { roster, signature: row.signature }
            const at = yield* now
            return yield* persist({ row, roster: { ...nextVersion(roster, at, roster.members), joinPolicy: input.joinPolicy } })
          }),
        )
      })

    /**
     * The owner's side of an admin action: the caller installation's did comes from the signed federation request, its role
     * from the roster held here, and the action runs with the same rules as a local one. Nothing is trusted from the
     * payload but what the action carries.
     */
    const peerAdmin = (input: typeof teamPeerAdmin.input.Type) =>
      write(
        Effect.gen(function* () {
          const installation = yield* peerInstallation()
          const row = yield* teamRow(input.team)
          yield* requireCreator(row)
          const roster = yield* currentRoster(row)
          yield* TeamAdmin.requireAdmin({ roster, installation, action: input.action })
          const intent = yield* TeamAdmin.intentOf(input.action, input.input)
          switch (intent.action) {
            case 'invite':
              return yield* mintInvite({ row, ttlMs: intent.ttlMs })
            case 'remove':
              return yield* removeMember({ team: row.team, member: intent.member })
            case 'promote':
              return yield* changeRole({ team: row.team, member: intent.member, role: 'admin' })
            case 'demote':
              return yield* changeRole({ team: row.team, member: intent.member, role: 'member' })
          }
        }),
      )

    /**
     * What authorizes one join: the invite code the joiner presents, which also names the team, or — with no code — the team
     * itself, when its policy is open. `claim` consumes a code, and only runs once the roster agrees the join goes ahead, so
     * a member that retries burns nothing.
     */
    const authorizeJoin = (options: { readonly team: string | undefined; readonly code: string | undefined; readonly at: number }) =>
      Effect.gen(function* () {
        if (options.code !== undefined) {
          const codeHash = yield* hashCode(options.code)
          const found = yield* store.invite(codeHash)
          if (Option.isNone(found))
            return yield* failure('invalid', 'no team invitation matches this code', 'Ask the team owner for a fresh code (`notre team invite <team>`).')
          const invite = found.value
          if (invite.usedAt !== null)
            return yield* failure(
              'forbidden',
              'this invitation code was already used',
              'Every code joins one installation once; ask the team owner for a new one.',
            )
          if (invite.expiresAt <= options.at)
            return yield* failure('expired', 'this invitation code expired', 'Ask the team owner for a new one (`notre team invite <team>`).')
          const claim = store
            .useInvite({ codeHash, at: options.at })
            .pipe(
              Effect.flatMap(claimed =>
                claimed
                  ? Effect.void
                  : failure('forbidden', 'this invitation code was already used', 'Every code joins one installation once; ask the team owner for a new one.'),
              ),
            )
          return { row: yield* teamRow(invite.team), claim }
        }
        if (options.team === undefined)
          return yield* failure(
            'invalid',
            'this join request names neither a team nor an invite code',
            'Join with a team link (`notre team join <link>`), or with the owner url and a code (`notre team join <url> <code>`).',
          )
        const row = yield* teamRow(options.team)
        if (!row.own)
          return yield* failure(
            'forbidden',
            `${row.team} is owned by ${row.owner}, not this installation`,
            'Ask the installation that owns the team to print its link (`notre team link <team>`), and join there.',
          )
        if (Roster.policyOf(yield* currentRoster(row)) !== 'open')
          return yield* failure(
            'forbidden',
            `${row.team} takes new members with an invite code, and this join presented none`,
            'Ask an admin for `notre team invite` — it mints a single-use code, which `notre team join <url> <code>` takes.',
          )

        return { row, claim: undefined }
      })

    const peerJoin = (input: typeof teamPeerJoin.input.Type) =>
      write(
        Effect.gen(function* () {
          const installation = yield* peerInstallation()
          const at = yield* now
          const authorized = yield* authorizeJoin({ team: input.team, code: input.code, at })
          const row = authorized.row
          yield* requireCreator(row)
          const roster = yield* currentRoster(row)
          if (roster.members.some(member => member.installation === installation))
            return yield* failure(
              'forbidden',
              `${installation} is already a member of ${row.team}`,
              'List the members with `notre team list` on the owning installation.',
            )
          if (authorized.claim !== undefined) yield* authorized.claim
          const member: TeamMember = {
            installation,
            url: input.url,
            participant: input.participant,
            // Self-declared like `name`: it groups a roster, it grants nothing.
            person: input.person ?? input.participant,
            name: input.name,
            role: 'member',
            joinedAt: at,
          }
          const signed = yield* persist({ row, roster: nextVersion(roster, at, [...roster.members, member]) })
          // A new member gets the team's visible threads at once, through the invitations the next feed hands over.
          yield* reconcileTeam(yield* teamRow(row.team))

          return signed
        }),
      )

    const peerRoster = (input: typeof teamPeerRoster.input.Type) =>
      Effect.gen(function* () {
        const installation = yield* peerInstallation()
        const row = yield* teamRow(input.team)
        const roster = yield* currentRoster(row)
        if (!roster.members.some(member => member.installation === installation))
          return yield* failure(
            'forbidden',
            `${installation} is not a member of ${input.team}`,
            'Ask the team owner for an invite code (`notre team invite <team>`), then join it with `notre team join <url> <code>`.',
          )

        return { roster, signature: row.signature }
      })

    /** Pages of 200 a team project is listed in; a project past 2000 threads is reported, never silently cut. */
    const maxThreadPages = 10

    const threadsFailure = (error: { readonly _tag: string; readonly hint?: string | undefined }) =>
      failure(
        'storage',
        error._tag === 'ThreadsInvalidCursor' ? 'the next page of threads was refused' : 'the threads of this project could not be listed',
        `${error.hint ?? 'the thread store refused the call'} Then retry; a team feed never answers from half a project.`,
      )

    /** A thread cannot be read here: a missing thread keeps its own meaning, a storage failure keeps its hint. */
    const threadReadFailure =
      (thread: string) => (error: { readonly _tag: string; readonly hint?: string | undefined; readonly message?: string | undefined }) =>
        error._tag === 'ThreadNotFound'
          ? failure('not-found', `no thread ${thread} on this installation`, 'List the threads with `notre threads list`, then set visibility on one of them.')
          : failure(
              'storage',
              `the thread ${thread} could not be read: ${error.message ?? error._tag}`,
              error.hint ?? 'Retry; if it keeps failing, check that the NOTREcode data folder is writable.',
            )

    /** Every local thread of one project, page by page: the team's visibility applies to all of them, not to one page. */
    const allThreads = (project: string) =>
      Effect.gen(function* () {
        const kernel = yield* Kernel
        const threads: Array<Thread> = []
        let cursor: string | undefined
        for (let page = 0; page < maxThreadPages; page++) {
          const found = yield* kernel.invoke(threadsList, cursor === undefined ? { project, limit: 200 } : { project, limit: 200, cursor })
          threads.push(...found.threads)
          if (found.next === null) return threads
          cursor = found.next
        }
        yield* Effect.logWarning('a team project has more threads than one feed lists; the first 2000 are shown', {
          project,
          listed: threads.length,
        })

        return threads
      })

    /**
     * Every thread this installation puts under one team, with the level its rows resolve to: the team's project, plus the
     * threads a thread-level row names outside it. A private thread is kept, so its grants get revoked.
     */
    const teamThreads = (row: TeamRow) =>
      Effect.gen(function* () {
        const kernel = yield* Kernel
        const rows = yield* store.visibility(row.team)
        const projectThreads = row.project === null ? [] : yield* allThreads(row.project).pipe(Effect.mapError(threadsFailure))
        const named = rows.flatMap(entry => (entry.scope === 'thread' ? [entry.key] : [])).filter(id => !projectThreads.some(thread => thread.id === id))
        const fetched = yield* Effect.forEach(named, id => Effect.map(Effect.option(kernel.invoke(threadsGet, { thread: id })), Option.toArray), {
          concurrency: 4,
        })

        return [...projectThreads, ...fetched.flat()].map(thread => ({
          thread,
          resource: ResourceIds.of({ owner: local.identity.did, thread: thread.id }),
          level: Visibility.resolve({ thread: thread.id, project: thread.project, rows }),
        }))
      })

    /** The states where a run still occupies its machine: a feed shows work going on, never a finished run's history. */
    const occupiedRunStates = ['queued', 'running', 'waiting', 'waitingApproval', 'paused'] as const

    /**
     * The runs going on in these threads, when the runs plugin is loaded: one `runs.list` for the whole feed, filtered to
     * the states that occupy a machine and grouped by thread here. A run's id and state, never its input or output.
     */
    const runsOf = (threads: ReadonlyArray<string>) =>
      Effect.gen(function* () {
        const kernel = yield* Kernel
        const found = new Map<string, FeedRun>()
        if (threads.length === 0 || Option.isNone(yield* Effect.option(kernel.operation('runs.list')))) return found
        const RunRow = Schema.Struct({ runId: Schema.String, threadId: Schema.NullOr(Schema.String), state: Schema.String })
        const answer = yield* Effect.option(kernel.invokeEncoded('runs.list', { states: [...occupiedRunStates], limit: 1_000 }))

        if (Option.isNone(answer)) return found
        const rows = Option.getOrUndefined(Schema.decodeUnknownOption(Schema.Array(RunRow))(answer.value)) ?? []
        const wanted = new Set(threads)
        // `runs.list` answers most recently updated first: the first row of a thread is the run to show for it.
        for (const row of rows) {
          if (row.threadId === null || !wanted.has(row.threadId) || found.has(row.threadId)) continue
          found.set(row.threadId, { id: row.runId, status: row.state })
        }
        return found
      })

    /**
     * Brings one team's shares in line with its visibility: every visible thread times every roster member but this
     * installation, handed to members through `threads.share`. `threads` is every thread this installation puts under the
     * team, private ones included, so hiding one takes its share back. Runs under the roster write permit, so two
     * reconciliations never share competing rights.
     */
    const reconcileTeam = (row: TeamRow) =>
      Effect.gen(function* () {
        const kernel = yield* Kernel
        const roster = yield* currentRoster(row)
        const threads = yield* teamThreads(row)
        const shown = Feed.shown(threads)
        const teammates = roster.members.filter(member => member.installation !== local.identity.did)
        const wanted = shown.flatMap(each =>
          teammates.map(member => ({ thread: each.resource, participant: member.participant, rights: Visibility.rights(each.level), level: each.level })),
        )
        return yield* reconcile({ team: row.team, kernel, threads: threads.map(each => each.resource), now: yield* now, wanted })
      })

    /** Takes back every share this installation issued for one team's threads: leaving, or ending a team. */
    const revokeTeam = (row: TeamRow) =>
      Effect.gen(function* () {
        const kernel = yield* Kernel
        const threads = yield* teamThreads(row)
        return yield* reconcile({ team: row.team, kernel, threads: threads.map(each => each.resource), now: yield* now, wanted: [] })
      })

    /**
     * The shares this installation signed for teammates, in the shape the revocation watch reads: a share that members
     * takes back, or that expires, leaves the list, which is what cuts a live watch it authorized.
     */
    const teamShareRows = Effect.gen(function* () {
      const kernel = yield* Kernel
      const issued = yield* issuedShares(kernel).pipe(Effect.orElseSucceed((): ReadonlyArray<IssuedShareRow> => []))

      return issued
        .filter(share => !share.revoked)
        .map((share): TeamGrantRow => ({ thread: share.resource, grantee: share.grantee, capabilityId: share.capabilityId, expiresAt: share.expiresAt }))
    })

    /** The row a visibility call names: a project of a repository this team shares, or one of this installation's threads. */
    const visibilityTargetOf = (input: typeof teamVisibility.input.Type, row: TeamRow) =>
      Effect.gen(function* () {
        if (input.project !== undefined) {
          const repos = Roster.reposOf(row)
          const key = yield* readRepoKey({ project: input.project, spawner })
          if (!repos.includes(key))
            return yield* failure(
              'invalid',
              `${input.project} is the repository ${key}, which ${row.team} does not share (it shares ${repos.join(', ')})`,
              `Set visibility on a clone of ${repos[0]}, or share that repository first: \`notre team repos ${row.team} --add ${input.project}\`.`,
            )
          // A joined installation adopts the project it sets visibility on, so the threads it already holds become visible.
          if (row.project === null) yield* store.setProject({ team: row.team, project: input.project })
          return { scope: 'project' as const, key: input.project }
        }
        const named = input.thread ?? ''
        const parsed = ResourceIds.parse(named)
        if (parsed !== undefined && parsed.owner !== local.identity.did)
          return yield* failure(
            'forbidden',
            `${named} is hosted by ${parsed.owner}, not this installation`,
            'Visibility is set on your own threads; the installation that hosts a thread sets it for that one.',
          )
        const thread = parsed?.thread ?? named
        yield* (yield* Kernel).invoke(threadsGet, { thread }).pipe(Effect.mapError(threadReadFailure(thread)))

        return { scope: 'thread' as const, key: thread }
      })

    const setVisibility = (input: typeof teamVisibility.input.Type) =>
      Effect.gen(function* () {
        yield* requireLocal
        const row = yield* teamRow(input.team)
        const target = yield* visibilityTargetOf(input, row)
        const at = yield* now
        yield* store.setVisibility({ team: row.team, scope: target.scope, key: target.key, level: input.level, updatedAt: at })
        // Re-read the row: a joined team may have just adopted the project, and the reconcile keys on it.
        yield* write(reconcileTeam(yield* teamRow(row.team)))

        return { team: row.team, scope: target.scope, key: target.key, level: input.level, updatedAt: at }
      })

    /** A peer call's answer decoded as this installation's own contract; a skew names both sides instead of guessing. */
    const decodeAnswer =
      <A, I>(codec: Schema.Codec<A, I>, what: string) =>
      (value: Schema.Json): Effect.Effect<A, TeamFailure> =>
        Schema.decodeUnknownEffect(codec)(value).pipe(
          Effect.mapError(error =>
            failure(
              'invalid',
              `${what} answered with a value this installation cannot read: ${error.message}`,
              'Both installations must run the same @notrecode/team contract; update the lagging one, then retry.',
            ),
          ),
        )

    /** A thread reference for a comment: a local id or a `notre://` link, refused when it is neither. */
    const commentThreadOf = (thread: string) =>
      ResourceIds.parse(thread) === undefined && !ResourceIds.isThreadId(thread)
        ? Effect.fail(Comments.unreadable(thread))
        : Effect.succeed(Comments.targetOf({ thread, self: local.identity.did }))

    /** The two sides a forwarded comment is read between: the thread's owner and this installation. */
    const ownerOf = (resource: string) => ({ owner: ResourceIds.parse(resource)?.owner ?? local.identity.did, self: local.identity.did })

    const comment = (input: typeof teamComment.input.Type) =>
      Effect.gen(function* () {
        const target = yield* commentThreadOf(input.thread)
        if (target.remote) {
          const kernel = yield* Kernel
          const answer = yield* Participants.asPartOf('team')(
            kernel.invoke(peersCall, { resource: target.resource, operation: teamComment.id, input: { thread: target.resource, text: input.text } }),
          ).pipe(Effect.mapError(asTeamFailure(teamComment.id)))
          const written = yield* decodeAnswer(TeamComment, teamComment.id)(answer)
          return Comments.fromOwner(written, ownerOf(target.resource))
        }
        const who = yield* caller()
        const stored = {
          id: WallClock.randomId(),
          thread: target.resource,
          author: who.participant,
          installation: yield* authorInstallation(),
          text: input.text,
          at: yield* now,
        }
        yield* store.putComment(stored)

        return Comments.toComment(stored, local.identity.did)
      })

    const comments = (input: typeof teamComments.input.Type) =>
      Effect.gen(function* () {
        const target = yield* commentThreadOf(input.thread)
        if (!target.remote) return { comments: (yield* store.comments(target.resource)).map(row => Comments.toComment(row, local.identity.did)) }
        const kernel = yield* Kernel
        const answer = yield* Participants.asPartOf('team')(
          kernel.invoke(peersCall, { resource: target.resource, operation: teamComments.id, input: { thread: target.resource } }),
        ).pipe(Effect.mapError(asTeamFailure(teamComments.id)))
        const read = yield* decodeAnswer(Schema.Struct({ comments: Schema.Array(TeamComment) }), teamComments.id)(answer)

        const sides = ownerOf(target.resource)
        return { comments: read.comments.map(comment => Comments.fromOwner(comment, sides)) }
      })

    /** This installation's own rows of one team: its visible threads, with their run state when the runs plugin is here. */
    const myFeedRows = (row: TeamRow, members: ReadonlyArray<TeamMember>) =>
      Effect.gen(function* () {
        const shown = Feed.shown(yield* teamThreads(row))
        const runs = yield* runsOf(shown.map(each => each.thread.id))
        const attendance = yield* Presence.of(shown.map(each => each.thread.id))

        const me = members.find(member => member.installation === local.identity.did)
        return Feed.rows({ team: row.team, repoKey: row.repoKey, owner: me?.name ?? local.identity.did, visible: shown, runs, attendance, redact })
      })

    /**
     * A teammate's rows of one team: one signed call per member, and a member that does not answer becomes an entry with
     * its reason, never a silently short list. The shares behind those rows are signed here when the level changes, and
     * the teammate accepts them itself through `peers.discover`, so the answer carries no invitation.
     */
    const peerFeed = (input: typeof teamPeerFeed.input.Type) =>
      Effect.gen(function* () {
        const installation = yield* peerInstallation()
        const row = yield* teamRow(input.team)
        const roster = yield* currentRoster(row)
        const member = roster.members.find(each => each.installation === installation)
        if (member === undefined)
          return yield* failure(
            'forbidden',
            `${installation} is not a member of ${input.team}`,
            'Ask the team owner for an invite code (`notre team invite <team>`), then join it with `notre team join <url> <code>`.',
          )

        return { rows: yield* myFeedRows(row, roster.members), invitations: [] }
      })

    /**
     * What the feed just showed, stored in the federation cache: one read answers a status screen, a teammate's run and an
     * offline `team.recent`, without asking a teammate again. Best effort — a cache that refuses never fails the feed.
     */
    const recordFeed = (shown: ReadonlyArray<FeedRow>) =>
      Effect.gen(function* () {
        const kernel = yield* Kernel
        const byTeam = new Map<string, Array<{ readonly resource: string; readonly title: string; readonly run: FeedRun | null }>>()
        for (const row of shown) {
          const entry = { resource: row.thread, title: row.title, run: row.run }
          const kept = byTeam.get(row.team)
          if (kept === undefined) byTeam.set(row.team, [entry])
          else kept.push(entry)
        }
        yield* Effect.forEach(
          [...byTeam],
          ([team, entries]) =>
            kernel.invoke(remoteThreadsRecord, { team, rows: entries }).pipe(
              Effect.catchCause(cause => Effect.as(Effect.logDebug('team rows were not cached', { cause }), { recorded: 0 })),
              Effect.asVoid,
            ),
          { concurrency: 2, discard: true },
        )
      })

    /** How long one teammate may take to answer: `team.feedTimeoutMs` (default 3 s), kept inside 100 ms – 60 s. */
    const feedTimeoutMs = Effect.gen(function* () {
      const asked = yield* resolveSetting({ key: feedTimeoutSetting, schema: Schema.Number })

      const chosen = Option.getOrElse(asked, () => defaultFeedTimeoutMs)
      return Math.round(Math.min(60_000, Math.max(100, chosen)))
    })

    /**
     * One teammate's rows, after accepting what it shares with this participant: discovering its offers is what makes the
     * team's threads readable here, and a refused discovery is kept as a problem next to the rows instead of a silent gap.
     */
    const peerFeedOf = (member: TeamMember, team: string) =>
      Effect.gen(function* () {
        const kernel = yield* Kernel
        const offered = yield* Effect.result(
          kernel.invoke(peersDiscover, { url: member.url, kind: 'thread', accept: true }).pipe(Effect.mapError(asTeamFailure(peersDiscover.id))),
        )
        const answer = yield* kernel
          .invoke(peersAsk, { url: member.url, operation: teamPeerFeed.id, input: { team } })
          .pipe(Effect.mapError(asTeamFailure(teamPeerFeed.id)))
        // A teammate never hands out an invitation here: it signs its own shares, and this installation accepted them
        // above. The field stays in the contract so an older installation still decodes the answer.
        const decoded = yield* decodeAnswer(
          Schema.Struct({ rows: Schema.Array(TeamFeedRow), invitations: Schema.Array(Schema.Unknown) }),
          teamPeerFeed.id,
        )(answer)

        return {
          rows: decoded.rows,
          accepted: Result.isSuccess(offered) ? offered.success.accepted : 0,
          refused: Result.isFailure(offered) ? offered.failure : undefined,
        }
      })

    /**
     * The network half of one team: re-read the roster of a team this installation joined, ask every teammate at once,
     * accept the grants their invitations carry. A member that does not answer is a problem naming it — nothing here
     * throws the team away, and the rows of the members that did answer are kept.
     */
    const syncTeam = (row: TeamRow) =>
      Effect.gen(function* () {
        const kernel = yield* Kernel
        const rows: Array<FeedRow> = []
        const problems: Array<TeamFeedProblem> = []
        const stop = () => ({ rows, problems, accepted: 0 })
        let roster = yield* currentRoster(row)
        if (!row.own) {
          // A removal or a new member shows up on the owner first: refresh before asking anyone, and say so when refused.
          const ownerMember = roster.members.find(member => member.installation === row.owner)
          if (ownerMember === undefined) {
            problems.push({
              member: row.owner,
              url: null,
              problem: `the roster of ${row.team} does not list the installation that owns it`,
              hint: 'Ask the owner for a fresh roster, or recreate the team.',
            })
            return stop()
          }
          const refreshed = yield* Effect.result(
            kernel
              .invoke(peersAsk, { url: ownerMember.url, operation: teamPeerRoster.id, input: { team: row.team } })
              .pipe(Effect.mapError(asTeamFailure(teamPeerRoster.id))),
          )
          if (Result.isFailure(refreshed)) {
            problems.push({ member: row.owner, url: ownerMember.url, problem: refreshed.failure.message, hint: refreshed.failure.hint })
            return stop()
          }
          const signed = yield* Effect.result(decodeRoster(refreshed.success))
          if (Result.isFailure(signed)) {
            problems.push({ member: row.owner, url: ownerMember.url, problem: signed.failure.message, hint: signed.failure.hint })
            return stop()
          }
          if (yield* Roster.verify({ identities, signed: signed.success })) {
            if (signed.success.roster.version > row.version)
              yield* write(
                store.saveRoster({
                  row: {
                    ...row,
                    name: signed.success.roster.name,
                    repoKey: signed.success.roster.repoKey,
                    repos: signed.success.roster.repos ?? null,
                    joinPolicy: signed.success.roster.joinPolicy ?? null,
                    version: signed.success.roster.version,
                    signature: signed.success.signature,
                    issuedAt: signed.success.roster.issuedAt,
                  },
                  members: signed.success.roster.members,
                }),
              )
            roster = signed.success.roster
          }
        }
        // Serving a feed is when this installation's own shares are brought up to date: a raise, a renewal or a
        // revocation of the threads it hosts is seen here, before any teammate is asked about them.
        if (row.own) yield* write(reconcileTeam(row))
        rows.push(...(yield* myFeedRows(row, roster.members)))
        const urls = new Map(roster.members.map(member => [member.installation, member.url] as const))
        const timeoutMs = yield* feedTimeoutMs
        // Every teammate at once, bounded: a wedged machine costs one timeout and one slot, never the whole feed.
        const gathered = yield* Feed.gather({
          timeoutMs,
          asks: roster.members.flatMap(member =>
            member.installation === local.identity.did
              ? []
              : [
                  {
                    member: member.installation,
                    ask: Effect.map(peerFeedOf(member, row.team), answer => ({ member, answer })).pipe(
                      // A member that answered with a refusal is the same kind of entry as one that ran out of time.
                      Effect.mapError(error => ({ member: member.installation, url: member.url, problem: error.message, hint: error.hint })),
                    ),
                  },
                ],
          ),
          onTimeout: member => ({
            member,
            url: urls.get(member) ?? null,
            problem: `${member} did not answer within ${timeoutMs} ms`,
            hint: 'Check that the machine is running and reachable (`notre status` there), or give it more time with `notre config set team.feedTimeoutMs <ms>`.',
          }),
        })

        let accepted = 0
        for (const { member, answer } of gathered.answered) {
          if (answer.refused !== undefined)
            problems.push({ member: member.installation, url: member.url, problem: answer.refused.message, hint: answer.refused.hint })
          accepted += answer.accepted
          rows.push(...answer.rows)
        }
        problems.push(...gathered.problems)
        return { rows, problems, accepted }
      })

    /**
     * Refreshes every selected team and stores what each member said, then answers the merged rows: the write half of
     * `team.feed`, named so a poller can run it on its own schedule.
     */
    const sync = (input: typeof teamSync.input.Type) =>
      Effect.gen(function* () {
        yield* requireLocal
        const teams = (yield* store.teams()).filter(row => input.team === undefined || row.team === input.team)
        if (teams.length === 0)
          return yield* failure(
            'not-found',
            input.team === undefined ? 'this installation is in no team' : `no team ${input.team} on this installation`,
            'Create one with `notre team create <project>`, or join one with `notre team join <url> <code>`.',
          )
        const rows: Array<FeedRow> = []
        const problems: Array<TeamFeedProblem> = []
        let accepted = 0
        // One team at a time: a team that cannot be read is that team's problem, never a reason to answer short.
        // oxlint-disable-next-line effect-antislop/no-sequential-effect-yield-in-loop
        for (const row of teams) {
          const team = yield* syncTeam(row)
          rows.push(...team.rows)
          problems.push(...team.problems)
          accepted += team.accepted
        }
        const merged = Feed.merge(rows)
        yield* recordFeed(merged)

        return { rows: merged, problems, accepted }
      })

    /**
     * The feed: refresh the teams, then answer what that found. Rows come from the members that answered now — a member
     * that did not is a problem, never a stale row a person would read as current — and the stored copy that outlives
     * them, with the age of its oldest fetch, is what `team.recent` reads.
     */
    const feed = (input: typeof teamFeed.input.Type) => sync(input)

    /**
     * The rows the last feed showed, read from the federation cache it recorded them in: no network call, so it answers
     * offline and on a wedged link. Only rows a team feed listed, never a thread shared outside a team.
     */
    const recent = (input: typeof teamRecent.input.Type) =>
      Effect.gen(function* () {
        const kernel = yield* Kernel
        const cached = yield* kernel
          .invoke(remoteThreadsCached, input.team === undefined ? {} : { team: input.team })
          .pipe(Effect.mapError(error => failure('storage', `the team feed cache could not be read: ${error.message}`, 'Run `notre team feed` to refresh it.')))

        const rows = cached.flatMap(row =>
          row.team === null ? [] : [{ team: row.team, thread: row.resource, title: row.title, owner: row.owner, run: row.run, fetchedAt: row.fetchedAt }],
        )
        rows.sort((left, right) => right.fetchedAt - left.fetchedAt || left.thread.localeCompare(right.thread))
        return { rows, fetchedAt: rows.length === 0 ? null : Math.min(...rows.map(row => row.fetchedAt)) }
      })

    return [
      contributeUi({ plugin: 'team', entries: [teamPanel] }),
      contribute(teamCreate).impl({ name: 'roster', strength: 'default', run: create }),
      contribute(teamInvite).impl({ name: 'roster', strength: 'default', run: invite }),
      contribute(teamJoin).impl({ name: 'roster', strength: 'default', run: join }),
      contribute(teamLink).impl({ name: 'roster', strength: 'default', run: link }),
      contribute(teamList).impl({ name: 'roster', strength: 'default', run: list }),
      contribute(teamPick).impl({ name: 'roster', strength: 'default', run: pick }),
      contribute(teamLeave).impl({ name: 'roster', strength: 'default', run: leave }),
      contribute(teamRemove).impl({ name: 'roster', strength: 'default', run: remove }),
      contribute(teamRepos).impl({ name: 'roster', strength: 'default', run: changeRepos }),
      contribute(teamPolicy).impl({ name: 'roster', strength: 'default', run: setPolicy }),
      contribute(teamPromote).impl({ name: 'roster', strength: 'default', run: input => setRole({ ...input, role: 'admin' }) }),
      contribute(teamDemote).impl({ name: 'roster', strength: 'default', run: input => setRole({ ...input, role: 'member' }) }),
      contribute(teamPeerJoin).impl({ name: 'roster', strength: 'default', run: peerJoin }),
      contribute(teamPeerRoster).impl({ name: 'roster', strength: 'default', run: peerRoster }),
      contribute(teamPeerAdmin).impl({ name: 'roster', strength: 'default', run: peerAdmin }),
      contribute(teamVisibility).impl({ name: 'visibility', strength: 'default', run: setVisibility }),
      contribute(teamFeed).impl({ name: 'feed', strength: 'default', run: feed }),
      contribute(teamSync).impl({ name: 'feed', strength: 'default', run: sync }),
      contribute(teamRecent).impl({ name: 'feed', strength: 'default', run: recent }),
      contribute(teamComment).impl({ name: 'comment', strength: 'default', run: comment }),
      contribute(teamComments).impl({ name: 'comment', strength: 'default', run: comments }),
      contribute(teamPeerFeed).impl({ name: 'feed', strength: 'default', run: peerFeed }),
      // A revoked share also ends the live watches it authorized: the stream is cut as soon as the capability is gone.
      whenLoaded(revocationWatch({ rows: { grants: () => teamShareRows } })),
      contribute(teamResolve).impl({
        name: 'resolve',
        strength: 'default',
        run: input => Resolve.resolve({ input, installation: local.identity.did, spawner }),
      }),
      // The Team audience from a signed roster; every other audience passes on to the plugin that decides it.
      whenLoaded(
        contribute(notificationsAudience).around({
          name: 'team-roster',
          wrap: next => request =>
            request.audience._tag !== 'Team'
              ? next(request)
              : Effect.gen(function* () {
                  if ((yield* CallerGrant) !== undefined)
                    return yield* Effect.fail(
                      teamAudienceUnsupported(
                        request.audience._tag,
                        'a transport caller cannot resolve which teammates a notification reaches',
                        'The adapter that publishes the event resolves its audience in-process; a paired device asks for its own inbox, never for a team roster.',
                      ),
                    )
                  if (request.audience._tag !== 'Team')
                    return yield* Effect.fail(
                      teamAudienceUnsupported(
                        request.audience._tag,
                        `a team does not decide the ${request.audience._tag} audience`,
                        'Compose the members notification audience resolver into the routing plugin for Owner, Thread, Participant and Caller.',
                      ),
                    )
                  const { team: teamId, role: asked } = request.audience
                  if (asked !== undefined && asked !== 'admin' && asked !== 'member')
                    return yield* Effect.fail(
                      teamAudienceUnsupported(
                        'Team',
                        `${asked} is not a team role`,
                        'A team role is `admin` or `member`; leave the role out to reach every member of the roster.',
                      ),
                    )
                  const row = yield* teamRow(teamId).pipe(
                    Effect.catchTag('TeamFailure', error =>
                      Effect.fail(
                        teamAudienceUnsupported(
                          'Team',
                          `no team ${teamId} on this installation, so its members cannot be resolved: ${error.message}`,
                          'List teams with `notre team list`, or join one with `notre team join <url> <code>`.',
                        ),
                      ),
                    ),
                  )
                  const roster = yield* rosterFrom(row).pipe(
                    Effect.catchTag('TeamFailure', error =>
                      Effect.fail(teamAudienceUnsupported('Team', `the roster of ${teamId} could not be read: ${error.message}`, error.hint)),
                    ),
                  )
                  const signed = { roster, signature: row.signature }
                  const verified = yield* Roster.verify({ identities, signed })
                  if (!verified)
                    return yield* Effect.fail(
                      teamAudienceUnsupported(
                        'Team',
                        `the roster of ${teamId} does not verify against its owner key, so nobody is notified`,
                        'The stored copy changed outside this installation; join the team again for a fresh signed roster, or ask its owner to re-sign it.',
                      ),
                    )
                  const recipients = TeamAudience.recipients({ signed, verified, role: asked })
                  if (recipients.length === 0)
                    return yield* Effect.fail(
                      teamAudienceUnsupported(
                        'Team',
                        `${teamId} has no ${asked === undefined ? 'member' : `${asked} member`} to notify`,
                        'Check the roster with `notre team list`, or drop the role from the audience to reach every member.',
                      ),
                    )
                  if (TeamAudience.overflow(recipients))
                    return yield* Effect.fail(
                      teamAudienceUnsupported(
                        'Team',
                        `${teamId} resolves to ${recipients.length} recipients, over the ${teamAudienceLimit} one event may reach`,
                        'Narrow the audience to one participant; a fan-out this wide is refused, never silently cut.',
                      ),
                    )

                  return recipients
                }),
        }),
      ),
      whenLoaded(
        allowPeerOperations({
          name: 'team',
          entries: [
            { operation: teamPeerJoin.id },
            { operation: teamPeerRoster.id },
            { operation: teamPeerAdmin.id },
            { operation: teamPeerFeed.id },
            // Comments ride the level's read right and name the thread itself: a capability to read it authorizes them.
            { operation: teamComment.id, resourceKind: 'thread', resourceField: 'thread', requires: 'messages.list' },
            { operation: teamComments.id, resourceKind: 'thread', resourceField: 'thread', requires: 'messages.list' },
          ],
        }),
      ),
      // The commit link: a workspace snapshot or integrate stamps `Notrecode-Thread: notre://<this installation>/thread/<id>`.
      ...CommitLinks.contributions({ owner: local.identity.did }),
      whenLoaded(
        exposeTools({
          name: 'team',
          entries: [
            { _tag: 'Tool', operation: teamCreate.id, cli: { path: ['team', 'create'], positional: ['project'] } },
            { _tag: 'Tool', operation: teamInvite.id, cli: { path: ['team', 'invite'], positional: ['team'] } },
            { _tag: 'Tool', operation: teamJoin.id, cli: { path: ['team', 'join'], positional: ['link'] } },
            { _tag: 'Tool', operation: teamLink.id, cli: { path: ['team', 'link'], positional: ['team'] } },
            { _tag: 'Tool', operation: teamList.id, cli: { path: ['team', 'list'] } },
            { _tag: 'Tool', operation: teamPick.id, cli: { path: ['team', 'pick'], positional: ['team'] } },
            { _tag: 'Tool', operation: teamLeave.id, cli: { path: ['team', 'leave'], positional: ['team'] } },
            { _tag: 'Tool', operation: teamRemove.id, destructive: true, cli: { path: ['team', 'remove'], positional: ['team', 'member'] } },
            { _tag: 'Tool', operation: teamRepos.id, cli: { path: ['team', 'repos'], positional: ['team'] } },
            { _tag: 'Tool', operation: teamPolicy.id, cli: { path: ['team', 'policy'], positional: ['team', 'joinPolicy'] } },
            { _tag: 'Tool', operation: teamPromote.id, cli: { path: ['team', 'promote'], positional: ['team', 'member'] } },
            { _tag: 'Tool', operation: teamDemote.id, cli: { path: ['team', 'demote'], positional: ['team', 'member'] } },
            { _tag: 'Tool', operation: teamVisibility.id, cli: { path: ['team', 'visibility'], positional: ['team', 'level'] } },
            { _tag: 'Tool', operation: teamFeed.id, cli: { path: ['team', 'feed'] } },
            { _tag: 'Tool', operation: teamSync.id, cli: { path: ['team', 'sync'] } },
            { _tag: 'Tool', operation: teamRecent.id, cli: { path: ['team', 'recent'] } },
            { _tag: 'Tool', operation: teamComment.id, cli: { path: ['team', 'comment'], positional: ['thread', 'text'] } },
            { _tag: 'Tool', operation: teamComments.id, cli: { path: ['team', 'comments'], positional: ['thread'] } },
            {
              _tag: 'Tool',
              operation: teamResolve.id,
              cli: { path: ['thread-of'], aliases: [['open']], positional: ['ref'] },
            },
            {
              _tag: 'Internal',
              operation: teamPeerJoin.id,
              reason: 'served to member installations over the signed federation channel; people join with team.join',
            },
            {
              _tag: 'Internal',
              operation: teamPeerRoster.id,
              reason: 'served to member installations over the signed federation channel; members read their team with team.list',
            },
            {
              _tag: 'Internal',
              operation: teamPeerAdmin.id,
              reason:
                'served to member installations over the signed federation channel; an admin of a joined team calls team.invite and friends, which forward here',
            },
            {
              _tag: 'Internal',
              operation: teamPeerFeed.id,
              reason: 'served to member installations over the signed federation channel; people read the activity with team.feed',
            },
          ],
        }),
      ),
    ]
  }),
})
