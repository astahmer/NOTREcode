import type { SqlStorage } from '@cloudflare/workers-types'
import { type Backup, type Claim, type ListedItem, type WorkCommand, type WorkResults } from '@notrecode/work-service-contract/contract'
import { Schema } from 'effect'

/**
 * The rules of one workspace over its SQLite tables. Every function is synchronous and runs inside one
 * `transactionSync`, so two people's commands never interleave. Who holds an item is a row of its own, apart from the
 * item: more people on one item, or another holder, is then a change of claims only.
 */

const day = 86_400_000
const takenFor = 7 * day
const handedInFor = 14 * day
const invitationFor = 7 * day

/**
 * What one workspace may hold, so no one table grows without a ceiling: the newest claims of an item (a late write names
 * an old number and is refused by not being the current one), the people, the invitations open at once, and the
 * computers one person may keep (the oldest goes when a new one comes).
 */
const kept = { claims: 5, members: 100, invitations: 100, tokens: 5 }

/** The one refusal the rules answer themselves: a ceiling, which the object turns into a 409 that says what to do. */
export type Full = { readonly _tag: 'Full'; readonly what: 'members' | 'invitations' }

const schema = [
  'CREATE TABLE IF NOT EXISTS meta (key TEXT PRIMARY KEY, value TEXT NOT NULL)',
  'CREATE TABLE IF NOT EXISTS items (id TEXT PRIMARY KEY, position INTEGER NOT NULL, title TEXT NOT NULL, text TEXT NOT NULL)',
  'CREATE TABLE IF NOT EXISTS done (id TEXT PRIMARY KEY)',
  // `number` grows per item and rows stay: a late write with an old number is always refused.
  'CREATE TABLE IF NOT EXISTS claims (item TEXT NOT NULL, number INTEGER NOT NULL, member TEXT NOT NULL, operation TEXT NOT NULL, state TEXT NOT NULL, ends_at INTEGER NOT NULL, pull_request INTEGER, PRIMARY KEY (item, number))',
  'CREATE TABLE IF NOT EXISTS members (id TEXT PRIMARY KEY, name TEXT NOT NULL, role TEXT NOT NULL, active INTEGER NOT NULL, invited_by TEXT)',
  'CREATE TABLE IF NOT EXISTS tokens (hash TEXT PRIMARY KEY, member TEXT NOT NULL)',
  // `for_member` is the person who asked for one more computer of their own; null brings a new person in.
  'CREATE TABLE IF NOT EXISTS invitations (hash TEXT PRIMARY KEY, name TEXT NOT NULL, role TEXT NOT NULL, invited_by TEXT NOT NULL, for_member TEXT, ends_at INTEGER NOT NULL)',
]

const Role = Schema.Literals(['maintainer', 'contributor'])
const Member = Schema.Struct({ id: Schema.String, name: Schema.String, role: Role })
export type Member = typeof Member.Type
const ClaimRow = Schema.Struct({
  number: Schema.Int,
  member: Schema.String,
  holder: Schema.String,
  operation: Schema.String,
  state: Schema.Literals(['taken', 'handed-in', 'ended']),
  ends_at: Schema.Int,
  pull_request: Schema.NullOr(Schema.Int),
})
const ItemRow = Schema.Struct({ id: Schema.String, position: Schema.Int, title: Schema.String, text: Schema.String })
const ListRow = Schema.Struct({
  id: Schema.String,
  title: Schema.String,
  text: Schema.String,
  done: Schema.Int,
  number: Schema.NullOr(Schema.Int),
  holder: Schema.NullOr(Schema.String),
  state: Schema.NullOr(Schema.String),
  ends_at: Schema.NullOr(Schema.Int),
  pull_request: Schema.NullOr(Schema.Int),
})
const InvitationRow = Schema.Struct({
  name: Schema.String,
  role: Role,
  invited_by: Schema.NullOr(Schema.String),
  for_member: Schema.NullOr(Schema.String),
  ends_at: Schema.Int,
})
const PersonRow = Schema.Struct({ name: Schema.String, role: Role, computers: Schema.Int, invited_by: Schema.NullOr(Schema.String) })
const StoredClaimRow = Schema.Struct({
  item: Schema.String,
  number: Schema.Int,
  member: Schema.String,
  operation: Schema.String,
  state: Schema.Literals(['taken', 'handed-in', 'ended']),
  ends_at: Schema.Int,
  pull_request: Schema.NullOr(Schema.Int),
})
const StoredMemberRow = Schema.Struct({ ...Member.fields, active: Schema.Int, invited_by: Schema.NullOr(Schema.String) })
const IdRow = Schema.Struct({ id: Schema.String })
const ValueRow = Schema.Struct({ value: Schema.String })
const CountRow = Schema.Struct({ count: Schema.Int })

type Command<K extends WorkCommand['_tag']> = Extract<WorkCommand, { readonly _tag: K }>
type ClaimKey = Pick<Command<'Extend'>, 'item' | 'epoch' | 'number'>

/** A secret made for this command and the hash that is stored of it. */
interface Fresh {
  readonly secret: string
  readonly hash: string
}

/** Every claim has its person, and nothing comes twice: rows that do not fit are never written. */
const fits = (backup: Backup, restorer: string) => {
  const people = new Set(backup.members.map(each => each.id))
  const active = backup.members.filter(each => each.active)
  const once = (keys: ReadonlyArray<string>) => new Set(keys).size === keys.length

  return (
    !people.has(restorer) &&
    once(backup.members.map(each => each.id)) &&
    once(active.map(each => each.name)) &&
    once(backup.items.map(each => each.id)) &&
    once(backup.done) &&
    once(backup.claims.map(each => `${each.item}.${String(each.number)}`)) &&
    backup.claims.every(each => people.has(each.member))
  )
}

const refused = <R extends string>(reason: R) => ({ _tag: 'Refused' as const, reason })

export const makeStore = (sql: SqlStorage, freshEpoch: () => string, liveClaims: number) => {
  for (const statement of schema) sql.exec(statement)
  const rows = <A, I>(row: Schema.Codec<A, I>) => {
    const decode = Schema.decodeUnknownSync(Schema.Array(row))
    return (query: string, ...values: ReadonlyArray<string | number>) => decode(sql.exec(query, ...values).toArray())
  }
  const values = rows(ValueRow)
  const ids = rows(IdRow)
  const items = rows(ItemRow)
  const members = rows(Member)
  const claims = rows(ClaimRow)
  const listed = rows(ListRow)
  const invitations = rows(InvitationRow)
  const people = rows(PersonRow)
  const counts = rows(CountRow)
  const storedClaims = rows(StoredClaimRow)
  const storedMembers = rows(StoredMemberRow)

  const setMeta = (key: string, value: string) =>
    sql.exec('INSERT INTO meta (key, value) VALUES (?, ?) ON CONFLICT (key) DO UPDATE SET value = excluded.value', key, value)
  const meta = (key: string) => values('SELECT value FROM meta WHERE key = ?', key)[0]?.value
  const counted = (query: string, ...values_: ReadonlyArray<string | number>) => counts(query, ...values_)[0]?.count ?? 0
  if (meta('epoch') === undefined) setMeta('epoch', freshEpoch())
  const epoch = () => meta('epoch') ?? ''
  const version = () => Number(meta('version') ?? '0')
  const tag = () => `${epoch()}.${meta('change') ?? '0'}`
  const changed = () => setMeta('change', String(Number(meta('change') ?? '0') + 1))

  const currentClaim = (item: string) =>
    claims(
      'SELECT c.number, c.member, m.name AS holder, c.operation, c.state, c.ends_at, c.pull_request FROM claims c JOIN members m ON m.id = c.member WHERE c.item = ? ORDER BY c.number DESC LIMIT 1',
      item,
    )[0]
  const asClaim = (row: typeof ClaimRow.Type): Claim => ({
    number: row.number,
    holder: row.holder,
    state: row.state === 'handed-in' ? 'handed-in' : 'taken',
    endsAt: row.ends_at,
  })
  const isLive = (row: typeof ClaimRow.Type, now: number) => row.state !== 'ended' && row.ends_at > now

  /** Why nobody can work on it now, if so. */
  const closed = (item: string) => {
    if (ids('SELECT id FROM items WHERE id = ?', item).length === 0) return refused('not-listed')
    return ids('SELECT id FROM done WHERE id = ?', item).length > 0 ? refused('done') : undefined
  }
  /** The live claim a write names: same epoch, same number, not run out. Who may write is the caller's question. */
  const namedClaim = (key: ClaimKey, now: number) => {
    const row = currentClaim(key.item)
    return row !== undefined && key.epoch === epoch() && key.number === row.number && isLive(row, now) ? row : undefined
  }
  const update = (key: ClaimKey, row: typeof ClaimRow.Type, next: Pick<typeof ClaimRow.Type, 'state' | 'ends_at' | 'pull_request'>) => {
    sql.exec(
      'UPDATE claims SET state = ?, ends_at = ?, pull_request = ? WHERE item = ? AND number = ?',
      next.state,
      next.ends_at,
      next.pull_request,
      key.item,
      key.number,
    )
    changed()
    return { _tag: 'Granted' as const, epoch: epoch(), claim: asClaim({ ...row, ...next }) }
  }

  const activeNamed = (name: string) => members('SELECT id, name, role FROM members WHERE name = ? AND active = 1', name)[0]
  const invitationOf = (
    given: { readonly name: string; readonly role: Member['role']; readonly invitedBy: string; readonly forMember: string | null },
    fresh: Fresh,
    now: number,
  ) => {
    const endsAt = now + invitationFor
    sql.exec(
      'INSERT INTO invitations (hash, name, role, invited_by, for_member, ends_at) VALUES (?, ?, ?, ?, ?, ?)',
      fresh.hash,
      given.name,
      given.role,
      given.invitedBy,
      given.forMember,
      endsAt,
    )

    return { _tag: 'Invited' as const, invitation: fresh.secret, endsAt }
  }

  const replaceList = (replaces: number, apply: () => boolean): WorkResults['Publish'] => {
    const current = version()
    if (replaces !== current) return { _tag: 'Moved', version: current }
    if (!apply()) return { _tag: 'Published', version: current }
    setMeta('version', String(current + 1))
    changed()
    return { _tag: 'Published', version: current + 1 }
  }

  return {
    tag,

    /** The active member a token hash belongs to. */
    memberOf: (hash: string) =>
      members('SELECT m.id, m.name, m.role FROM tokens t JOIN members m ON m.id = t.member WHERE t.hash = ? AND m.active = 1', hash)[0],

    list: (now: number) => ({
      _tag: 'List' as const,
      tag: tag(),
      version: version(),
      epoch: epoch(),
      now,
      items: listed(
        `SELECT i.id, i.title, i.text, EXISTS (SELECT 1 FROM done d WHERE d.id = i.id) AS done, c.number, m.name AS holder, c.state, c.ends_at,
           (SELECT p.pull_request FROM claims p WHERE p.item = i.id AND p.pull_request IS NOT NULL ORDER BY p.number DESC LIMIT 1) AS pull_request
         FROM items i
         LEFT JOIN claims c ON c.item = i.id AND c.number = (SELECT MAX(number) FROM claims WHERE item = i.id)
         LEFT JOIN members m ON m.id = c.member
         ORDER BY i.position`,
      ).map((row): ListedItem => ({
        id: row.id,
        title: row.title,
        text: row.text,
        done: row.done === 1,
        claim:
          row.number !== null && row.holder !== null && row.ends_at !== null && row.ends_at > now && (row.state === 'taken' || row.state === 'handed-in')
            ? { number: row.number, holder: row.holder, state: row.state, endsAt: row.ends_at }
            : null,
        pullRequest: row.pull_request,
      })),
    }),

    /** Writes only the rows that differ: the free plan counts written rows, and most publishes change a few items. */
    publish: (command: Command<'Publish'>) =>
      replaceList(command.replaces, () => {
        const old = new Map(items('SELECT id, position, title, text FROM items').map(row => [row.id, row]))
        // An id that comes twice keeps its last line: written twice, it would look changed in every publish.
        const next = [...new Map(command.items.map(item => [item.id, item])).values()]
        let written = 0
        for (const [position, item] of next.entries()) {
          const before = old.get(item.id)
          old.delete(item.id)
          if (before?.position === position && before.title === item.title && before.text === item.text) continue
          written += 1
          sql.exec(
            'INSERT INTO items (id, position, title, text) VALUES (?, ?, ?, ?) ON CONFLICT (id) DO UPDATE SET position = excluded.position, title = excluded.title, text = excluded.text',
            item.id,
            position,
            item.title,
            item.text,
          )
        }
        for (const id of old.keys()) sql.exec('DELETE FROM items WHERE id = ?', id)
        return written + old.size > 0
      }),

    publishDone: (command: Command<'PublishDone'>) =>
      replaceList(command.replaces, () => {
        const old = new Set(ids('SELECT id FROM done').map(row => row.id))
        const next = new Set(command.ids)
        const added = [...next].filter(id => !old.has(id))
        const reopened = [...old].filter(id => !next.has(id))
        for (const id of added) sql.exec('INSERT INTO done (id) VALUES (?)', id)
        for (const id of reopened) sql.exec('DELETE FROM done WHERE id = ?', id)
        return added.length + reopened.length > 0
      }),

    take: (member: Member, command: Command<'Take'>, now: number): WorkResults['Take'] => {
      const current = currentClaim(command.item)
      if (current !== undefined && isLive(current, now))
        return current.member === member.id && current.operation === command.operation
          ? { _tag: 'Granted', epoch: epoch(), claim: asClaim(current) }
          : { _tag: 'Held', claim: asClaim(current) }
      // A retry that arrives after its claim ended must not take the item again.
      const spent = counts(
        'SELECT COUNT(*) AS count FROM claims WHERE item = ? AND member = ? AND operation = ?',
        command.item,
        member.id,
        command.operation,
      )[0]
      if (spent !== undefined && spent.count > 0) return refused('claim-ended')
      const no = closed(command.item)
      if (no !== undefined) return no
      // A hand-in still counts, or a made-up number would free the place. Work that is done or off the list does not.
      const holds = () =>
        counted(
          "SELECT COUNT(*) AS count FROM claims c JOIN items i ON i.id = c.item WHERE c.member = ? AND c.state <> 'ended' AND c.ends_at > ? AND c.item NOT IN (SELECT id FROM done)",
          member.id,
          now,
        )
      if (member.role === 'contributor' && holds() >= liveClaims) return refused('too-many-claims')
      const claim = { number: (current?.number ?? 0) + 1, holder: member.name, state: 'taken' as const, endsAt: now + takenFor }
      sql.exec(
        "INSERT INTO claims (item, number, member, operation, state, ends_at) VALUES (?, ?, ?, ?, 'taken', ?)",
        command.item,
        claim.number,
        member.id,
        command.operation,
        claim.endsAt,
      )
      sql.exec('DELETE FROM claims WHERE item = ? AND number <= ?', command.item, claim.number - kept.claims)
      changed()
      return { _tag: 'Granted', epoch: epoch(), claim }
    },

    /** The holder extends the work; once it is handed in only a maintainer does, whose answer it waits for. */
    extend: (member: Member, command: Command<'Extend'>, now: number): WorkResults['Extend'] => {
      const row = namedClaim(command, now)
      const allowed = row !== undefined && (row.state === 'handed-in' ? member.role === 'maintainer' : row.member === member.id)
      if (!allowed) return refused('claim-ended')
      return (
        closed(command.item) ??
        update(command, row, { state: row.state, ends_at: now + (row.state === 'handed-in' ? handedInFor : takenFor), pull_request: row.pull_request })
      )
    },

    handIn: (member: Member, command: Command<'HandIn'>, now: number): WorkResults['HandIn'] => {
      const row = namedClaim(command, now)
      if (row === undefined || row.member !== member.id) return refused('claim-ended')
      const no = closed(command.item)
      if (no !== undefined) return no
      // The same link again is a retry: it must not move the deadline.
      if (row.state === 'handed-in' && row.pull_request === command.pullRequest) return { _tag: 'Granted', epoch: epoch(), claim: asClaim(row) }
      const deadline = row.state === 'handed-in' ? row.ends_at : now + handedInFor
      return update(command, row, { state: 'handed-in', ends_at: deadline, pull_request: command.pullRequest })
    },

    giveBack: (member: Member, command: Command<'GiveBack'>, now: number): WorkResults['GiveBack'] => {
      const row = namedClaim(command, now)
      if (row === undefined || row.member !== member.id) return refused('claim-ended')
      update(command, row, { state: 'ended', ends_at: now, pull_request: row.pull_request })
      return { _tag: 'GivenBack' }
    },

    /** For a new person only: a name somebody holds is refused, so no one hands out another person's rights. */
    invite: (member: Member, command: Command<'Invite'>, fresh: Fresh, now: number): WorkResults['Invite'] | Full => {
      if (activeNamed(command.name) !== undefined) return refused('already-a-member')
      sql.exec('DELETE FROM invitations WHERE ends_at <= ?', now)
      // A person's own invitation for one more computer is not counted: there is one per person at most.
      if (counted('SELECT COUNT(*) AS count FROM invitations WHERE for_member IS NULL') >= kept.invitations) return { _tag: 'Full', what: 'invitations' }

      return invitationOf({ name: command.name, role: command.role, invitedBy: member.id, forMember: null }, fresh, now)
    },

    /** One more computer for the person who asks; a second ask replaces the first one's invitation. */
    addComputer: (member: Member, fresh: Fresh, now: number): WorkResults['AddComputer'] => {
      sql.exec('DELETE FROM invitations WHERE for_member = ?', member.id)

      return invitationOf({ name: member.name, role: member.role, invitedBy: member.id, forMember: member.id }, fresh, now)
    },

    /** Ends every computer of this person but the one that asks, and the open invitation for one more. */
    endOtherComputers: (member: Member, token: string): WorkResults['EndOtherComputers'] => {
      const computers = counted('SELECT COUNT(*) AS count FROM tokens WHERE member = ? AND hash <> ?', member.id, token)
      sql.exec('DELETE FROM tokens WHERE member = ? AND hash <> ?', member.id, token)
      sql.exec('DELETE FROM invitations WHERE for_member = ?', member.id)

      return { _tag: 'ComputersEnded', computers }
    },

    people: (): WorkResults['People'] => ({
      _tag: 'People',
      people: people(
        `SELECT m.name, m.role, (SELECT COUNT(*) FROM tokens t WHERE t.member = m.id) AS computers, i.name AS invited_by
         FROM members m LEFT JOIN members i ON i.id = m.invited_by WHERE m.active = 1 ORDER BY m.name`,
      ).map(row => ({ name: row.name, role: row.role, computers: row.computers, invitedBy: row.invited_by })),
    }),

    /** Swaps an invitation for a token, once. The host's setup code works only while nobody has joined. */
    join: (
      invitation: { readonly hash: string; readonly setup: string | undefined },
      fresh: Fresh & { readonly member: string },
      now: number,
    ): WorkResults['Join'] | Full | undefined => {
      const nobody = members('SELECT id, name, role FROM members LIMIT 1').length === 0
      const found =
        nobody && invitation.hash === invitation.setup
          ? { name: 'maintainer', role: 'maintainer' as const, invited_by: null, for_member: null, ends_at: now + 1 }
          : invitations('SELECT name, role, invited_by, for_member, ends_at FROM invitations WHERE hash = ?', invitation.hash)[0]
      if (found === undefined || found.ends_at <= now) return undefined
      // Two invitations of one name can be open at once: the first one used makes the person, the other makes nobody.
      if (found.for_member === null && activeNamed(found.name) !== undefined) return undefined
      // Refused before anything is written, so a full workspace does not burn the invitation it cannot take.
      if (found.for_member === null && counted('SELECT COUNT(*) AS count FROM members WHERE active = 1') >= kept.members)
        return { _tag: 'Full', what: 'members' }
      sql.exec('DELETE FROM invitations WHERE hash = ?', invitation.hash)
      const member = found.for_member ?? fresh.member
      if (found.for_member === null)
        sql.exec('INSERT INTO members (id, name, role, active, invited_by) VALUES (?, ?, ?, 1, ?)', member, found.name, found.role, found.invited_by)
      sql.exec('INSERT INTO tokens (hash, member) VALUES (?, ?)', fresh.hash, member)
      // The oldest computer of that person goes, so the count never grows past its ceiling.
      sql.exec(
        'DELETE FROM tokens WHERE member = ? AND rowid NOT IN (SELECT rowid FROM tokens WHERE member = ? ORDER BY rowid DESC LIMIT ?)',
        member,
        member,
        kept.tokens,
      )
      return { _tag: 'Joined', token: fresh.secret, name: found.name, role: found.role }
    },

    /** Ends everything the person has at once: tokens, claims, and the open invitations for them or by them. */
    remove: (command: Command<'Remove'>, now: number): WorkResults['Remove'] => {
      const gone = activeNamed(command.name)
      sql.exec('DELETE FROM invitations WHERE name = ?', command.name)
      if (gone === undefined) return refused('not-a-member')
      const others = members("SELECT id, name, role FROM members WHERE role = 'maintainer' AND active = 1 AND id <> ?", gone.id)
      if (others.length === 0) return refused('last-maintainer')
      sql.exec('UPDATE members SET active = 0 WHERE id = ?', gone.id)
      sql.exec('DELETE FROM tokens WHERE member = ?', gone.id)
      sql.exec('DELETE FROM invitations WHERE invited_by = ?', gone.id)
      const live = counts("SELECT COUNT(*) AS count FROM claims WHERE member = ? AND state <> 'ended' AND ends_at > ?", gone.id, now)[0]?.count ?? 0
      sql.exec("UPDATE claims SET state = 'ended', ends_at = ? WHERE member = ? AND state <> 'ended' AND ends_at > ?", now, gone.id, now)
      changed()
      return { _tag: 'Removed', claimsEnded: live }
    },

    exported: (workspace: string): WorkResults['Export'] => ({
      _tag: 'Exported',
      backup: {
        format: 1,
        workspace,
        version: version(),
        items: items('SELECT id, position, title, text FROM items ORDER BY position').map(({ id, title, text }) => ({ id, title, text })),
        done: ids('SELECT id FROM done ORDER BY id').map(row => row.id),
        claims: storedClaims('SELECT item, number, member, operation, state, ends_at, pull_request FROM claims ORDER BY item, number').map(
          ({ ends_at, pull_request, ...row }) => ({ ...row, endsAt: ends_at, pullRequest: pull_request }),
        ),
        members: storedMembers('SELECT id, name, role, active, invited_by FROM members ORDER BY rowid').map(({ invited_by, active, ...row }) => ({
          ...row,
          active: active === 1,
          invitedBy: invited_by,
        })),
      },
    }),

    /**
     * Writes a backup into a workspace that holds nothing but the maintainer who asks. It gives nobody access: they go
     * on as the maintainer of their name in the backup, or beside its people, and everybody else is a name to invite
     * again, whose claims end here so no item waits for somebody who cannot come. The epoch is new: a write from before
     * the restore is refused, whatever number it names.
     */
    restore: (
      member: Member,
      { backup }: Command<'Restore'>,
      into: { readonly workspace: string; readonly epoch: string },
      now: number,
    ): WorkResults['Restore'] => {
      const used = counted(
        'SELECT (SELECT COUNT(*) FROM items) + (SELECT COUNT(*) FROM done) + (SELECT COUNT(*) FROM claims) + (SELECT COUNT(*) FROM members WHERE id <> ?) AS count',
        member.id,
      )
      if (used > 0) return refused('not-empty')
      if (backup.workspace !== into.workspace) return refused('other-workspace')
      if (!fits(backup, member.id)) return refused('broken-backup')
      sql.exec('DELETE FROM invitations')
      const self = backup.members.find(each => each.active && each.name === member.name && each.role === 'maintainer')
      if (self !== undefined) {
        sql.exec('DELETE FROM members WHERE id = ?', member.id)
        sql.exec('UPDATE tokens SET member = ? WHERE member = ?', self.id, member.id)
      }
      for (const each of backup.members)
        sql.exec(
          'INSERT INTO members (id, name, role, active, invited_by) VALUES (?, ?, ?, ?, ?)',
          each.id,
          each.name,
          each.role,
          each === self ? 1 : 0,
          each.invitedBy,
        )
      for (const [position, each] of backup.items.entries())
        sql.exec('INSERT INTO items (id, position, title, text) VALUES (?, ?, ?, ?)', each.id, position, each.title, each.text)
      for (const id of backup.done) sql.exec('INSERT INTO done (id) VALUES (?)', id)
      for (const each of backup.claims) {
        const released = each.member !== self?.id && each.state !== 'ended' && each.endsAt > now
        sql.exec(
          'INSERT INTO claims (item, number, member, operation, state, ends_at, pull_request) VALUES (?, ?, ?, ?, ?, ?, ?)',
          each.item,
          each.number,
          each.member,
          each.operation,
          released ? 'ended' : each.state,
          released ? now : each.endsAt,
          each.pullRequest,
        )
      }
      setMeta('version', String(backup.version))
      setMeta('epoch', into.epoch)
      changed()

      return {
        _tag: 'Restored',
        items: backup.items.length,
        toInvite: backup.members.filter(each => each.active && each !== self).map(({ name, role }) => ({ name, role })),
      }
    },
  }
}
