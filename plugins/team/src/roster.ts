import { KeyIdentities, type KeyIdentity } from '@notrecode/runtime-contracts/key-identity'
import { ResourceIds } from '@notrecode/federation/contracts'
import { Effect, Option, Stream } from 'effect'
import { ChildProcess, ChildProcessSpawner } from 'effect/process'
import { type SignedRoster, type TeamJoinPolicy, type TeamMember, type TeamPerson, type TeamRoster, TeamFailure } from './contracts.ts'
import { type Remote, Remotes, pickRemote, repoKey } from './repo-key.ts'

const sorted = (members: ReadonlyArray<TeamMember>): ReadonlyArray<TeamMember> =>
  [...members].sort(
    (left, right) => left.joinedAt - right.joinedAt || (left.installation < right.installation ? -1 : left.installation > right.installation ? 1 : 0),
  )

/** Signing and verifying a team roster: the owner signs, every member verifies against the owner key in the team id. */
export class Roster {
  /**
   * The installation that owns a team is the owner key embedded in its id: `notre://<owner key>/team/<uuid>`. So a member
   * verifies a roster without a directory or a second trust channel, and a peer cannot answer with a roster of its own.
   */
  static readonly ownerOfTeam = (team: string): string | undefined => {
    const parsed = ResourceIds.parseAny(team)
    return parsed?.kind === 'team' ? parsed.owner : undefined
  }

  /**
   * The repositories a roster shares, `repoKey` first. A v1 roster has no `repos` (its row stores `null`) and shares the
   * one it names; the field is optional rather than defaulted so the version an older installation signed still verifies
   * byte for byte.
   */
  static readonly reposOf = (roster: { readonly repoKey: string; readonly repos?: ReadonlyArray<string> | null | undefined }): ReadonlyArray<string> =>
    roster.repos === null || roster.repos === undefined || roster.repos.length === 0 ? [roster.repoKey] : roster.repos

  /** Who may join: `request` is the default a new team is signed with, and a v1 roster reads as `invite`. */
  static readonly policyOf = (roster: { readonly joinPolicy?: TeamJoinPolicy | undefined }): TeamJoinPolicy => roster.joinPolicy ?? 'invite'

  /** The person a member installation acts for: one person's two machines group under one entry. */
  static readonly personOf = (member: TeamMember): string => member.person ?? member.participant

  /** A roster's members grouped by person, people in did order: `team.list` reads one line per person. */
  static readonly people = (members: ReadonlyArray<TeamMember>): ReadonlyArray<TeamPerson> => {
    const byPerson = new Map<string, Array<TeamMember>>()
    for (const member of members) {
      const person = Roster.personOf(member)
      const found = byPerson.get(person)
      if (found === undefined) byPerson.set(person, [member])
      else found.push(member)
    }
    return [...byPerson.entries()].sort(([left], [right]) => (left < right ? -1 : left > right ? 1 : 0)).map(([person, group]) => ({ person, members: group }))
  }

  /** Signs one roster version with this installation's key. Only the owning installation signs. */
  static readonly sign = (options: { readonly identity: KeyIdentity; readonly roster: TeamRoster }): Effect.Effect<SignedRoster> =>
    Effect.map(options.identity.sign({ ...options.roster, members: sorted(options.roster.members) }), signature => ({
      roster: { ...options.roster, members: sorted(options.roster.members) },
      signature,
    }))

  /** Verifies a stored or received roster: `false` covers a wrong key, a tampered roster and a malformed id. */
  static readonly verify = (options: { readonly identities: KeyIdentities['Service']; readonly signed: SignedRoster }): Effect.Effect<boolean> => {
    const owner = Roster.ownerOfTeam(options.signed.roster.team)
    if (owner === undefined) return Effect.succeed(false)
    return options.identities.verify({ did: owner, payload: options.signed.roster, signature: options.signed.signature })
  }
}

const capture = (stream: Stream.Stream<Uint8Array, { readonly message: string }>) => Stream.decodeText(stream).pipe(Stream.mkString)

const noRemote = (project: string, detail: string) =>
  new TeamFailure({
    reason: 'no-remote',
    message: `the project at ${project} has no git remote to key a team by (${detail})`,
    hint: 'Add one first: `git remote add origin git@github.com:<owner>/<repo>.git` (or `jj git remote add origin …`), then create the team again. A project without a remote cannot join a team.',
  })

const listed = <A>(
  outcome: Option.Option<{ readonly stdout: string; readonly exitCode: number }>,
  parse: (output: string) => ReadonlyArray<A>,
): ReadonlyArray<A> => {
  if (Option.isNone(outcome)) return []
  return outcome.value.exitCode === 0 ? parse(outcome.value.stdout) : []
}

/**
 * Reads the project's shared repository key: `jj git remote list` first, `git remote -v` when jj is missing or the directory
 * is not a jj repository, then the same normalisation teammates use. Spawns through Effect's `ChildProcess`, never a shell.
 */
export const readRepoKey = Effect.fn('repo key read')(function* (options: {
  readonly project: string
  readonly spawner: ChildProcessSpawner.ChildProcessSpawner['Service']
}): Effect.fn.Return<string, TeamFailure> {
  const attempt = (command: string, args: ReadonlyArray<string>) =>
    Effect.scoped(
      Effect.gen(function* () {
        const handle = yield* options.spawner.spawn(ChildProcess.make(command, args, { cwd: options.project, stdin: 'ignore', forceKillAfter: '1 second' }))
        // Drain stdout before waiting on the exit code: a full pipe would block the child.
        const stdout = yield* capture(handle.stdout)
        const exitCode = yield* handle.exitCode

        return { stdout, exitCode: Number(exitCode) }
      }),
    ).pipe(
      // A missing executable and "not a jj repository" are the expected reasons to ask git next; when neither answers,
      // the caller still gets no-remote with the project path and a recovery hint, never a silent empty key.
      Effect.option,
    )

  let remote: Remote | undefined = pickRemote(
    listed(yield* attempt('jj', ['--no-pager', '--color=never', '--ignore-working-copy', 'git', 'remote', 'list']), Remotes.jj),
  )
  if (remote === undefined) remote = pickRemote(listed(yield* attempt('git', ['remote', '-v']), Remotes.git))
  if (remote === undefined) return yield* noRemote(options.project, 'no remote is listed')
  const key = repoKey(remote.url)
  if (key === undefined) return yield* noRemote(options.project, `remote ${remote.name} is ${remote.url}`)

  return key
})

/** A repository key as `team.list` shows it: `host/path`, with no scheme, no user and no leading slash. */
const keyPattern = /^[^/:@\s]+\/\S+$/u

/** A value that names a directory to read a remote from, rather than a key `team.list` already shows. */
const isPath = (value: string) => value.startsWith('/') || value.startsWith('./') || value.startsWith('../')

/**
 * One repository a `team.repos` change names: an absolute (or `./`, `../`) project path, whose remote is normalised into
 * the key teammates share, or a key as `team.list` shows it. Anything else is refused with both spellings that work.
 */
export const repoRefKey = (options: {
  readonly value: string
  readonly spawner: ChildProcessSpawner.ChildProcessSpawner['Service']
}): Effect.Effect<string, TeamFailure> =>
  Effect.suspend(() => {
    if (isPath(options.value)) return readRepoKey({ project: options.value, spawner: options.spawner })
    const normalised = repoKey(options.value)
    if (normalised !== undefined) return Effect.succeed(normalised)
    if (keyPattern.test(options.value)) return Effect.succeed(options.value)
    return Effect.fail(
      new TeamFailure({
        reason: 'invalid',
        message: `${options.value} is neither a repository key nor a project path`,
        hint: 'Pass the project folder (e.g. `/work/api`) or the key `notre team list` shows for a repository (e.g. `github.com/acme/api`).',
      }),
    )
  })
